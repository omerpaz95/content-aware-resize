// SPDX-License-Identifier: Apache-2.0
/**
 * Web Worker entry point: a thin shell around `seamEngine.js` (protocol
 * documented there). Imports only DOM-free modules.
 */
import { createSeamEngine } from './seamEngine.js'

const engine = createSeamEngine((msg, transfer) => self.postMessage(msg, transfer ?? []))

self.onmessage = (event) => engine.handle(event.data)
