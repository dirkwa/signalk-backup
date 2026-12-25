// Source plugins offer their full-export data in process through the
// PropertyValue EXPORT_OFFERS_PROPERTY (contract: docs/export-offers.md), so
// an export needs no HTTP request and no login when security is on (#92).

import { Readable } from 'node:stream'
import type { ExportRequestOptions, ExportTransport } from './transport.js'

export const EXPORT_OFFERS_PROPERTY = 'signalk-backup:exporters'
const SUPPORTED_API_VERSION = 1

/**
 * What a plugin emits under EXPORT_OFFERS_PROPERTY; docs/export-offers.md
 * says how to offer it.
 */
export interface BackupExportOffer {
  apiVersion: 1
  /** The emitting plugin's own id; an offer naming another plugin is ignored. */
  pluginId: string
  /** The JSON body the plugin's `/api/full-export/<path>` route answers. */
  getJson(path: readonly string[], opts: ExportRequestOptions): Promise<unknown>
  /** The body that route answers, as a stream. */
  getStream(path: readonly string[], opts: ExportRequestOptions): Promise<Readable>
}

export interface PropertyValuesApp {
  onPropertyValues(name: string, cb: (values: unknown[]) => void): () => void
}

function isOffer(value: unknown, setter: unknown): value is BackupExportOffer {
  if (!value || typeof value !== 'object') return false
  const o = value as Record<string, unknown>
  return (
    o.apiVersion === SUPPORTED_API_VERSION &&
    typeof o.pluginId === 'string' &&
    // A plugin may offer only its own data.
    o.pluginId === setter &&
    typeof o.getJson === 'function' &&
    typeof o.getStream === 'function'
  )
}

/** The offers made since Signal K started, the latest per plugin; follows one subscription from start() to stop(). */
export class ExportOffers {
  private offers = new Map<string, BackupExportOffer>()
  private unsubscribe: (() => void) | null = null

  start(app: PropertyValuesApp): void {
    this.stop()
    this.unsubscribe = app.onPropertyValues(EXPORT_OFFERS_PROPERTY, (values) => {
      const offers = new Map<string, BackupExportOffer>()
      for (const pv of values) {
        if (!pv || typeof pv !== 'object') continue
        const { value, setter } = pv as { value?: unknown; setter?: unknown }
        if (isOffer(value, setter)) offers.set(value.pluginId, value)
      }
      this.offers = offers
    })
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.offers = new Map()
  }

  /** The plugins that have made an offer. */
  offeringPlugins(): string[] {
    return [...this.offers.keys()]
  }

  /** The in-process transport to a plugin, or undefined when it has made no offer. */
  transportFor(pluginId: string): ExportTransport | undefined {
    const offer = this.offers.get(pluginId)
    if (!offer) return undefined
    return {
      getJson: (path, opts) => offer.getJson(path, opts),
      getStream: async (path, opts) => {
        const stream = await offer.getStream(path, opts)
        if (!(stream instanceof Readable)) {
          throw new Error(`${pluginId} returned no readable stream`)
        }
        return stream
      }
    }
  }
}
