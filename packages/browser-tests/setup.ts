import { Buffer } from "buffer";
import "./polyfills/shared-array-buffer/index.js";

// Make Buffer available globally for browser tests
globalThis.Buffer = Buffer;
