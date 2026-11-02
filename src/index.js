// SPDX-License-Identifier: Apache-2.0
/**
 * content-aware-resize — content-aware image resizing (seam carving) with
 * forward energy, for the browser and Node.
 *
 * Entry points, from high to low level:
 *   resize / removeObject       RGBA in, RGBA out (resize.js)
 *   createSeamRunner            the same off the main thread, with previews (seamRunner.js)
 *   createSeamEngine            the worker's message protocol, DOM-free (seamEngine.js)
 *   createPipeline / projectStages  plans → carved stages → any resolution (seamPipeline.js)
 *   createSeamCarver / applySeams   the incremental carver and seam projection (seamCarver.js)
 *   fracsForAspect, …           size maths (seamSizing.js)
 */
export { resize, removeObject } from './resize.js'
export {
  createSeamRunner, SeamCancelledError, DEFAULT_PROXY_MAX_PIXELS, DEFAULT_CARVE_MAX_PIXELS,
} from './seamRunner.js'
export { createSeamEngine } from './seamEngine.js'
export {
  MAX_CHANGE, MASK_THRESHOLD, planStages, createPipeline, projectStages, downsample, fitPixels, regionMask,
} from './seamPipeline.js'
export {
  MASK_NONE, MASK_PROTECT, MASK_REMOVE,
  packImage, intensity, transpose, transposeImage, blendPixels,
  energy, forwardEnergy, minSeam, removeSeam, insertSeams,
  createSeamCarver, applySeams, carve,
} from './seamCarver.js'
export {
  MIN_FRAC, MAX_FRAC, ASPECT_PRESETS, ratioForLabel, clampFrac, pxAt, fracsForAspect, matchingAspect, removalAxis,
} from './seamSizing.js'
