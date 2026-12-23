// Browsers only expose SharedArrayBuffer to cross-origin isolated pages, but
// webidl-conversions (used by mongodb-connection-string-url via whatwg-url)
// reads getters from its prototype as soon as it is loaded. Provide just enough
// of it for that to succeed. The getters throw, so that nothing is ever
// identified as a SharedArrayBuffer.
function notSharedArrayBuffer(): never {
    throw new TypeError("not a SharedArrayBuffer");
}

if (typeof globalThis.SharedArrayBuffer === "undefined") {
    class SharedArrayBufferStub {
        get byteLength(): number {
            return notSharedArrayBuffer();
        }
        get growable(): boolean {
            return notSharedArrayBuffer();
        }
    }
    globalThis.SharedArrayBuffer = SharedArrayBufferStub as unknown as SharedArrayBufferConstructor;
}
