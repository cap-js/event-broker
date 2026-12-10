# Welcome to @cap-js/event-broker

[![REUSE status](https://api.reuse.software/badge/github.com/cap-js/event-broker)](https://api.reuse.software/info/github.com/cap-js/event-broker)

## About this project

CDS plugin providing integration with SAP Cloud Application Event Hub (technical name: `event-broker`).

## Table of Contents

- [About this project](#about-this-project)
- [Requirements](#requirements)
- [Setup](#setup)
- [ORD Integration](#ord-integration)
- [Support, Feedback, Contributing](#support-feedback-contributing)
- [Code of Conduct](#code-of-conduct)
- [Licensing](#licensing)

## Requirements

See [Getting Started](https://cap.cloud.sap/docs/get-started/in-a-nutshell) on how to jumpstart your development and grow as you go with SAP Cloud Application Programming Model (CAP).
To learn about messaging in CAP, please consult the guide on [Events & Messaging](https://cap.cloud.sap/docs/guides/messaging/).

## Setup

Install the plugin via:

```bash
npm add @cap-js/event-broker
```

Then, set the `kind` of your messaging service to `event-broker`:

```jsonc
"cds": {
  "requires": {
    "messaging": {
      "kind": "event-broker"
    }
  }
}
```

The [CloudEvents](https://cloudevents.io/) format is enforced since it is required by SAP Cloud Application Event Hub.

Authentication in the SAP Cloud Application Event Hub integration is based on the [Identity Authentication service (IAS)](https://help.sap.com/docs/cloud-identity-services/cloud-identity-services/getting-started-with-identity-service-of-sap-btp) of [SAP Cloud Identity Services](https://help.sap.com/docs/cloud-identity-services).
If you are not using [IAS-based Authentication](https://cap.cloud.sap/docs/node.js/authentication#ias), you will need to trigger the loading of the IAS credentials into your app's `cds.env` via an additional `requires` entry:

```jsonc
"cds": {
  "requires": {
    "ias": { // any name
      "vcap": {
        "label": "identity"
      }
    }
  }
}
```

For more information, please see [SAP Cloud Application Event Hub](https://help.sap.com/docs/sap-cloud-application-event-hub) in SAP Help Portal.

## Parameters

### webhookSizeLimit

To set a size limit for events accepted by the webhook, set the `webhookSizeLimit`parameter in the `package.json` file in the root folder of your app, e.g.

```jsonc
"cds": {
  "requires": {
    "messaging": {
      "kind": "event-broker",
      "webhookSizeLimit": "1mb"
    }
  }
}
```

If the parameter is not set, the [global request body size limit](https://cap.cloud.sap/docs/node.js/cds-server#maximum-request-body-size) ``cds.env.server.body_parser.limit`` is taken into account. If this parameter is not set either, the default value of ``1mb``is used.

## ORD Integration

When both `@cap-js/event-broker` and `@cap-js/ord` plugins are installed, the Event Broker plugin can expose consumed events as an **Integration Dependency** in the ORD document.

### Using the `@ORD.Extensions.eventResource.ordId` annotation

Annotate the events you consume with `@ORD.Extensions.eventResource.ordId`, giving the ORD ID of the external event resource they belong to. Subscribe to these events as usual, with `messaging.on()`:

```cds
// srv/services.cds
service EventService {
  @ORD.Extensions.eventResource.ordId: 'sap.s4:eventResource:CE_BUSINESSPARTNEREVENTS:v1'
  event sap.s4.beh.businesspartner.v1.BusinessPartner.Changed.v1 { /* ... */ }
}
```

```javascript
// srv/server.js
const cds = require("@sap/cds");

cds.once("served", async () => {
  const messaging = await cds.connect.to("messaging");

  messaging.on(
    "sap.s4.beh.businesspartner.v1.BusinessPartner.Changed.v1",
    async (event) => {
      console.log("Event received:", event);
    },
  );
});
```

The `@ORD.Extensions.eventResource.ordId` value should match the event resource identifier from the SAP Business Accelerator Hub or your event source's ORD document.

### Multiple Event Types per Event Resource

A single event resource can contain multiple event types. Simply annotate related events with the same `@ORD.Extensions.eventResource.ordId`:

```cds
service EventService {
  @ORD.Extensions.eventResource.ordId: 'sap.s4:eventResource:CE_BUSINESSPARTNEREVENTS:v1'
  event sap.s4.beh.businesspartner.v1.BusinessPartner.Changed.v1 { /* ... */ }

  @ORD.Extensions.eventResource.ordId: 'sap.s4:eventResource:CE_BUSINESSPARTNEREVENTS:v1'
  event sap.s4.beh.businesspartner.v1.BusinessPartner.Created.v1 { /* ... */ }
}
```

The plugin automatically groups event types by their `@ORD.Extensions.eventResource.ordId`.

### Configuring the Integration Dependency's package

The generated Integration Dependency requires a `partOfPackage` (mandatory per the ORD specification). Its ordId and package default to the `@cap-js/ord` naming: the namespace is `cds.env.ord.namespace`, or `customer.<package name without non-alphanumeric characters>` if not set, and the package is `<namespace>:package:<package name without non-alphanumeric characters>:v1`. If your app uses a custom package layout (e.g. because `sap:*` policy levels are configured), override it explicitly. The placeholders `{namespace}` and `{type}` (resolves to `package`) are supported, as in `@cap-js/ord`:

```json
// .cdsrc.json
{
  "ord": {
    "integrationDependency": {
      "partOfPackage": "{namespace}:{type}:events:v1"
    }
  }
}
```

### How it works

At runtime, once services are served, the Event Broker plugin:

1. Determines all events actually consumed via `messaging.on()`
2. Looks up their `@ORD.Extensions.eventResource.ordId` annotation in the CDS model and groups event types by it
3. Publishes the Integration Dependency via the CDS event `ord.extension.publish`

### Example ORD Output

```json
{
  "integrationDependencies": [
    {
      "ordId": "customer.myapp:integrationDependency:consumedEvents:v1",
      "title": "Consumed Events",
      "partOfPackage": "customer.myapp:package:myapp:v1",
      "aspects": [
        {
          "title": "Subscribed Event Types",
          "eventResources": [
            {
              "ordId": "sap.s4:eventResource:CE_BUSINESSPARTNEREVENTS:v1",
              "subset": [
                {
                  "eventType": "sap.s4.beh.businesspartner.v1.BusinessPartner.Changed.v1"
                },
                {
                  "eventType": "sap.s4.beh.businesspartner.v1.BusinessPartner.Created.v1"
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

### Non-breaking

The `@ORD.Extensions.eventResource.ordId` annotation is **non-breaking** - existing code using `messaging.on()` continues to work unchanged. Only events that are both consumed via `messaging.on()` and annotated with `@ORD.Extensions.eventResource.ordId` will appear in the ORD Integration Dependency.

## Support, Feedback, Contributing

This project is open to feature requests/suggestions, bug reports etc. via [GitHub issues](https://github.com/cap-js/event-broker/issues). Contribution and feedback are encouraged and always welcome. For more information about how to contribute, the project structure, as well as additional contribution information, see our [Contribution Guidelines](CONTRIBUTING.md).

## Security / Disclosure

If you find any bug that may be a security problem, please follow our instructions at [in our security policy](https://github.com/cap-js/event-broker/security/policy) on how to report it. Please do not create GitHub issues for security-related doubts or problems.

## Code of Conduct

We as members, contributors, and leaders pledge to make participation in our community a harassment-free experience for everyone. By participating in this project, you agree to abide by its [Code of Conduct](https://github.com/cap-js/.github/blob/main/CODE_OF_CONDUCT.md) at all times.

## Licensing

Copyright 2024 SAP SE or an SAP affiliate company and event-broker contributors. Please see our [LICENSE](LICENSE) for copyright and license information. Detailed information including third-party components and their licensing/copyright information is available [via the REUSE tool](https://api.reuse.software/info/github.com/cap-js/event-broker).
