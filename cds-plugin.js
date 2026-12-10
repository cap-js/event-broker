const cds = require('@sap/cds')
const CDS_8 = cds.version.split('.')[0] < 9

const express = require('express')
const https = require('https')
const crypto = require('crypto')

const _JSONorString = string => {
  try {
    return JSON.parse(string)
  } catch {
    return string
  }
}

// Some messaging systems don't adhere to the standard that the payload has a `data` property.
// For these cases, we interpret the whole payload as `data`.
const normalizeIncomingMessage = message => {
  const _payload = typeof message === 'object' ? message : _JSONorString(message)
  let data, headers
  // Note: `typeof null === 'object'`, so guard explicitly to avoid `'data' in null` throwing.
  if (_payload !== null && typeof _payload === 'object' && 'data' in _payload) {
    data = _payload.data
    headers = { ..._payload }
    delete headers.data
  } else {
    data = _payload
    headers = {}
  }

  if (CDS_8) return { data, headers, inbound: true }
  return { data, headers }
}

const usedWebhookEndpoints = new Set()

async function request(options, data) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      const chunks = []
      res.on('data', chunk => {
        chunks.push(chunk)
      })
      res.on('end', () => {
        const response = {
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString()
        }
        if (res.statusCode > 299) {
          reject({ message: response.body })
        } else {
          resolve(response)
        }
      })
    })
    req.on('error', error => {
      reject(error)
    })
    if (data) {
      req.write(JSON.stringify(data))
    }
    req.end()
  })
}

function _validateCertificate(req, res, next) {
  this.LOG._debug && this.LOG.debug('event broker trying to authenticate via mTLS')

  if (req.headers['x-ssl-client-verify'] !== '0') {
    this.LOG._debug && this.LOG.debug('cf did not validate client certificate.')
    return res.status(401).json({ message: 'Unauthorized' })
  }

  if (!req.headers['x-forwarded-client-cert']) {
    this.LOG._debug && this.LOG.debug('no certificate in xfcc header.')
    return res.status(401).json({ message: 'Unauthorized' })
  }

  const clientCertObj = new crypto.X509Certificate(
    `-----BEGIN CERTIFICATE-----\n${req.headers['x-forwarded-client-cert']}\n-----END CERTIFICATE-----`
  )
  const clientCert = clientCertObj.toLegacyObject()

  if (!this.isMultitenancy && !clientCertObj.checkPrivateKey(this.auth.privateKey))
    return res.status(401).json({ message: 'Unauthorized' })

  const cfSubject = Buffer.from(req.headers['x-ssl-client-subject-cn'], 'base64').toString()
  if (
    this.auth.validationCert.subject.CN !== clientCert.subject.CN ||
    this.auth.validationCert.subject.CN !== cfSubject
  ) {
    this.LOG._debug && this.LOG.debug('certificate subject does not match')
    return res.status(401).json({ message: 'Unauthorized' })
  }
  this.LOG._debug && this.LOG.debug('incoming Subject CN is valid.')

  if (this.auth.validationCert.issuer.CN !== clientCert.issuer.CN) {
    this.LOG._debug && this.LOG.debug('Certificate issuer subject does not match')
    return res.status(401).json({ message: 'Unauthorized' })
  }
  this.LOG._debug && this.LOG.debug('incoming issuer subject CN is valid.')

  if (this.auth.validationCert.issuer.O !== clientCert.issuer.O) {
    this.LOG._debug && this.LOG.debug('Certificate issuer org does not match')
    return res.status(401).json({ message: 'Unauthorized' })
  }
  this.LOG._debug && this.LOG.debug('incoming Issuer Org is valid.')

  if (this.auth.validationCert.issuer.OU !== clientCert.issuer.OU) {
    this.LOG._debug && this.LOG.debug('certificate issuer OU does not match')
    return res.status(401).json({ message: 'Unauthorized' })
  }
  this.LOG._debug && this.LOG.debug('certificate issuer OU is valid.')

  const valid_from = new Date(clientCert.valid_from)
  const valid_to = new Date(clientCert.valid_to)
  const now = new Date(Date.now())
  if (valid_from <= now && valid_to >= now) {
    this.LOG._debug && this.LOG.debug('certificate validation completed')
    next()
  } else {
    this.LOG.error('Certificate expired')
    return res.status(401).json({ message: 'Unauthorized' })
  }
}

// Logger for ORD integration (outside class context)
const LOG = cds.log('event-broker')

class EventBroker extends cds.MessagingService {
  async init() {
    await super.init()
    cds.once('listening', () => {
      this.startListening()
    })
    // ORD Integration Dependencies are derived from `@ORD.Extensions.eventResource.ordId` annotations on consumed events
    cds.once('served', () => {
      publishOrdExtension(this.subscribedTopics)
    })
    this.isMultitenancy = cds.env.requires.multitenancy || cds.env.profiles.includes('mtx-sidecar')

    this.auth = {} // { kind: 'cert', validationCert?, privateKey? } or { kind: 'ias', ias }

    // determine auth.kind
    if (this.options.x509) {
      if (!this.options.x509.cert && !this.options.x509.certPath)
        throw new Error(`${this.name}: Event Broker with x509 option requires \`x509.cert\` or \`x509.certPath\`.`)
      if (!this.options.x509.pkey && !this.options.x509.pkeyPath)
        throw new Error(`${this.name}: Event Broker with x509 option requires \`x509.pkey\` or \`x509.pkeyPath\`.`)
      this.auth.kind = 'cert' // byo cert, unofficial
    } else {
      let ias
      for (const k in cds.env.requires) {
        const r = cds.env.requires[k]
        if (r.vcap?.label === 'identity' || r.kind === 'ias') ias = r
      }
      // multitenant receiver-only services don't need x509, check for ias existence
      if (!this.isMultitenancy || ias) {
        this.auth.kind = 'ias'
        this.auth.ias = ias
      } else this.auth.kind = 'cert'
    }

    if (!this.auth.kind || (this.auth.kind === 'ias' && !this.auth.ias))
      throw new Error(`${this.name}: Event Broker requires your app to be bound to an IAS instance.`)

    if (this.auth.kind === 'cert') {
      if (this.isMultitenancy && !this.options.credentials?.certificate)
        throw new Error(
          `${this.name}: \`certificate\` not found in Event Broker binding information. You need to bind your app to an Event Broker instance.`
        )
      this.auth.validationCert = new crypto.X509Certificate(
        this.isMultitenancy ? this.options.credentials.certificate : this.agent.options.cert
      ).toLegacyObject()
      this.auth.privateKey = !this.isMultitenancy && crypto.createPrivateKey(this.agent.options.key)
    }

    this.LOG._debug && this.LOG.debug('using auth: ' + this.auth.kind)
  }

  get agent() {
    return (this.__agentCache ??=
      this.auth.kind === 'ias'
        ? new https.Agent({
          cert: this.auth.ias.credentials.certificate,
          key: this.auth.ias.credentials.key
        })
        : new https.Agent({
          cert:
            this.options.x509.cert ??
            cds.utils.fs.readFileSync(cds.utils.path.resolve(cds.root, this.options.x509.certPath)),
          key:
            this.options.x509.pkey ??
            cds.utils.fs.readFileSync(cds.utils.path.resolve(cds.root, this.options.x509.pkeyPath))
        }))
  }

  async handle(msg) {
    if (msg.inbound) return super.handle(msg)
    if (!this.options.credentials) throw new Error(`${this.name}: No credentials found for Event Broker service.`)
    if (!this.options.credentials.ceSource)
      throw new Error(`${this.name}: Emitting events is not supported by Event Broker plan \`event-connectivity\`.`)
    const _msg = this.message4(msg)
    await this.emitToEventBroker(_msg)
  }

  startListening() {
    if (!this._listenToAll.value && !this.subscribedTopics.size) return
    this.registerWebhookEndpoints()
  }

  async emitToEventBroker(msg) {
    // TODO: CSN definition probably not needed, just in case...
    //   See if there's a CSN entry for that event
    //   const found = cds?.model.definitions[topicOrEvent]
    //   if (found) return found  // case for fully-qualified event name
    //   for (const def in cds.model?.definitions) {
    //     const definition = cds.model.definitions[def]
    //     if (definition['@topic'] === topicOrEvent) return definition
    //   }

    try {
      const hostname = this.options.credentials.eventing.http.x509.url.replace(/^https?:\/\//, '')

      // take over and cleanse cloudevents headers
      const headers = { ...(msg.headers ?? {}) }

      const ceId = headers.id
      delete headers.id

      const ceSource = headers.source
      delete headers.source

      const ceType = headers.type
      delete headers.type

      const ceSpecversion = headers.specversion
      delete headers.specversion

      // const ceDatacontenttype = headers.datacontenttype // not part of the HTTP API
      delete headers.datacontenttype

      // const ceTime  = headers.time // not part of the HTTP API
      delete headers.time

      const options = {
        hostname: hostname,
        method: 'POST',
        headers: {
          'ce-id': ceId,
          'ce-source': ceSource,
          'ce-type': ceType,
          'ce-specversion': ceSpecversion,
          'Content-Type': 'application/json' // because of { data, ...headers } format
        },
        agent: this.agent
      }

      this.LOG._debug && this.LOG.debug('HTTP headers:', JSON.stringify(options.headers))
      this.LOG._debug && this.LOG.debug('HTTP body:', JSON.stringify(msg.data))
      // what about headers?
      // TODO: Clarify if we should send `{ data, ...headers }` vs.  `data` + HTTP headers (`ce-*`)
      //       Disadvantage with `data` + HTTP headers is that they're case insensitive -> information loss, but they're 'closer' to the cloudevents standard
      await request(options, { data: msg.data, ...headers }) // TODO: fetch does not work with mTLS as of today, requires another module. see https://github.com/nodejs/node/issues/48977
      this.LOG.info('Emit', { topic: msg.event })
    } catch (e) {
      this.LOG.error('Emit failed:', e.message)
      throw e
    }
  }

  prepareHeaders(headers, event) {
    if (!('source' in headers)) {
      if (!this.options.credentials.ceSource)
        throw new Error(`${this.name}: Cannot emit event: Parameter \`ceSource\` not found in Event Broker binding.`)
      // where the systemId will be blank for the MT plan service instance binding and contain the value of the global account id for the EC Plan
      const systemId = this.options.credentials.systemId ? this.options.credentials.systemId : cds.context.tenant
      headers.source = `${this.options.credentials.ceSource[0]}/${systemId}`
    }
    super.prepareHeaders(headers, event)
  }

  registerWebhookEndpoints() {
    const webhookBasePath = this.options.webhookPath
    if (usedWebhookEndpoints.has(webhookBasePath))
      throw new Error(
        `${this.name}: Event Broker: Webhook endpoint already registered. Use a different one with \`options.webhookPath\`.`
      )
    usedWebhookEndpoints.add(webhookBasePath)
    // auth
    if (this.auth.kind === 'ias') {
      let ias_auth
      try {
        ias_auth = require('@sap/cds/lib/srv/middlewares/auth/ias-auth.js')
      } catch {
        ias_auth = require('@sap/cds/lib/auth/ias-auth') // fallback for older @sap/cds version
      }
      cds.app.use(webhookBasePath, cds.middlewares.context())
      cds.app.use(webhookBasePath, ias_auth(this.auth.ias))
      cds.app.use(webhookBasePath, (err, _req, res, next) => {
        if (err == 401 || err.code == 401) return res.status(401).json({ message: 'Unauthorized' })
        return next(err)
      })
      cds.app.use(webhookBasePath, (_req, res, next) => {
        const { user } = cds.context
        if (user.is('system-user') && (user.authInfo?.token ?? user.tokenInfo).azp === this.options.credentials.ias.clientId) {
          // the token was fetched by event broker -> OK
          return next()
        }
        if (user.is('internal-user')) {
          // the token was fetched by own credentials -> OK (for testing, developer dashboard, etc.)
          return next()
        }
        res.status(401).json({ message: 'Unauthorized' })
      })
    } else {
      cds.app.post(webhookBasePath, _validateCertificate.bind(this))
    }

    const limit = this.options.webhookSizeLimit ?? cds.env.server.body_parser?.limit ?? "1mb"
    cds.app.post(webhookBasePath, express.json({ limit }))
    cds.app.post(webhookBasePath, this.onEventReceived.bind(this))
  }

  async onEventReceived(req, res) {
    try {
      const event = req.headers['ce-type'] // TG27: type contains namespace, so there's no collision
      const tenant = req.headers['ce-sapconsumertenant']

      // take over cloudevents headers (`ce-*`) without the prefix
      const headers = {}
      for (const header in req.headers) {
        if (header.startsWith('ce-')) headers[header.slice(3)] = req.headers[header]
      }

      const msg = normalizeIncomingMessage(req.body)
      msg.event = event
      Object.assign(msg.headers, headers)
      if (this.isMultitenancy) msg.tenant = tenant

      // for cds.context.http
      msg._ = {}
      msg._.req = req
      msg._.res = res

      const context = { user: cds.User.privileged, _: msg._ }
      if (msg.tenant) context.tenant = msg.tenant

      if (CDS_8) await this.tx(context, tx => tx.emit(msg))
      else await this.processInboundMsg(context, msg)
      this.LOG._debug && this.LOG.debug('Event processed successfully.')
      return res.status(200).json({ message: 'OK' })
    } catch (e) {
      this.LOG.error('ERROR during inbound event processing:', e)
      res.status(500).json({ message: 'Internal Server Error!' })
    }
  }

}

// ============================================================================
// ORD Integration Dependency via `@ORD.Extensions.eventResource.ordId` CDS Annotation
// ============================================================================

const ORD_ID_ANNOTATION = '@ORD.Extensions.eventResource.ordId'

/**
 * Determine the consumed events that are annotated with `@ORD.Extensions.eventResource.ordId` in the CDS model
 * and group them by that annotation's value.
 *
 * @param {Map<string, string>} subscribedTopics - topic -> event name, as tracked by cds.MessagingService
 * @returns {Map<string, string[]>} ordId -> event type names
 */
function getOrdAnnotatedConsumedEvents(subscribedTopics) {
  const subscribedEvents = new Set(subscribedTopics.values())
  const ordIdToEvents = new Map()

  for (const name in cds.model?.definitions ?? {}) {
    const def = cds.model.definitions[name]
    if (def.kind !== 'event' || !def[ORD_ID_ANNOTATION] || !subscribedEvents.has(name)) continue
    if (!ordIdToEvents.has(def[ORD_ID_ANNOTATION])) ordIdToEvents.set(def[ORD_ID_ANNOTATION], [])
    ordIdToEvents.get(def[ORD_ID_ANNOTATION]).push(name)
  }

  return ordIdToEvents
}

/**
 * Technical application name as used by `@cap-js/ord`: the `package.json` name without non-alphanumeric characters.
 *
 * @returns {string}
 */
function getAppTechnicalName() {
  const pkg = JSON.parse(cds.utils.fs.readFileSync(cds.utils.path.join(cds.root, 'package.json'), 'utf-8'))
  return pkg.name.replace(/[^a-zA-Z0-9]/g, '')
}

/**
 * Resolve `{namespace}` / `{type}` style placeholders the way `@cap-js/ord` does for `ordId` and `partOfPackage`.
 *
 * @param {string|undefined} value
 * @param {Record<string, string>} context
 * @returns {string|undefined}
 */
function resolvePlaceholders(value, context) {
  return Object.entries(context).reduce((result, [key, replacement]) => result?.replaceAll(`{${key}}`, replacement), value)
}

/**
 * Derive the default `partOfPackage` ordId, matching the `@cap-js/ord` plugin's own
 * default package naming convention (`<namespace>:package:<technicalName>:v1`).
 *
 * @param {string} ordNamespace
 * @returns {string}
 */
function getDefaultPartOfPackage(ordNamespace) {
  return `${ordNamespace}:package:${getAppTechnicalName()}:v1`
}

/**
 * Build Integration Dependency extension data for the ORD plugin from `@ORD.Extensions.eventResource.ordId`-annotated,
 * actually consumed events.
 *
 * @param {Map<string, string>} subscribedTopics - topic -> event name, as tracked by cds.MessagingService
 * @returns {object|null} Custom ORD content with integrationDependencies, or null if nothing to publish
 */
function buildIntegrationDependencyExtension(subscribedTopics) {
  const ordIdToEvents = getOrdAnnotatedConsumedEvents(subscribedTopics)
  if (ordIdToEvents.size === 0) return null

  const eventResources = [...ordIdToEvents].map(([ordId, events]) => ({
    ordId,
    subset: events.map(eventType => ({ eventType }))
  }))

  // same default as `@cap-js/ord`: customer.<package name without non-alphanumeric characters>
  const ordNamespace = cds.env?.ord?.namespace || `customer.${getAppTechnicalName()}`
  // `partOfPackage` is mandatory per the ORD spec; allow overriding via cds.env.ord.integrationDependency
  const partOfPackage =
    resolvePlaceholders(cds.env?.ord?.integrationDependency?.partOfPackage, { type: 'package', namespace: ordNamespace }) ||
    getDefaultPartOfPackage(ordNamespace)

  return {
    integrationDependencies: [{
      ordId: `${ordNamespace}:integrationDependency:consumedEvents:v1`,
      title: 'Consumed Events',
      version: '1.0.0',
      releaseStatus: 'active',
      visibility: 'public',
      partOfPackage,
      mandatory: false,
      aspects: [{
        title: 'Subscribed Event Types',
        mandatory: false,
        eventResources
      }]
    }]
  }
}

/**
 * Publish ORD extension via CDS event, once services are served.
 *
 * @param {Map<string, string>} subscribedTopics - topic -> event name, as tracked by cds.MessagingService
 */
function publishOrdExtension(subscribedTopics) {
  const extensionData = buildIntegrationDependencyExtension(subscribedTopics)
  if (!extensionData) return

  LOG.info(`Publishing ORD extension with ${extensionData.integrationDependencies[0].aspects[0].eventResources.length} eventResource(s)`)

  cds.emit('ord.extension.publish', {
    id: 'event-broker-consumed-events',
    data: extensionData
  })
}

module.exports = EventBroker
