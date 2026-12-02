"use strict";

const zlib = require("node:zlib");

const COMPRESSIBLE_CONTENT_TYPE = /^(?:text\/|application\/(?:json|javascript|xml|xhtml\+xml))/i;

function selectEncoding(acceptEncoding = "") {
    const header = String(acceptEncoding || "").toLowerCase();
    if (header.includes("gzip")) return "gzip";
    if (header.includes("deflate")) return "deflate";
    return null;
}

function createCompressionMiddleware({ thresholdBytes = 1024 } = {}) {
    return function compressionMiddleware(req, res, next) {
        if (req.method === "HEAD") return next();
        if (req.path === "/api/events") return next();

        const encoding = selectEncoding(req.headers?.["accept-encoding"]);
        if (!encoding || typeof res.send !== "function") return next();

        const originalSend = res.send.bind(res);
        res.send = function compressedSend(body) {
            if (res.headersSent || res.getHeader?.("Content-Encoding")) {
                return originalSend(body);
            }

            const contentType = String(res.getHeader?.("Content-Type") || "");
            if (contentType.includes("text/event-stream")) {
                return originalSend(body);
            }

            let rawBuffer = null;
            if (Buffer.isBuffer(body)) {
                rawBuffer = body;
            } else if (typeof body === "string") {
                rawBuffer = Buffer.from(body, "utf8");
            } else {
                return originalSend(body);
            }

            if (contentType && !COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
                return originalSend(body);
            }
            if (rawBuffer.length < thresholdBytes) {
                return originalSend(body);
            }

            try {
                const compressed = encoding === "gzip"
                    ? zlib.gzipSync(rawBuffer, { level: 6 })
                    : zlib.deflateSync(rawBuffer, { level: 6 });

                if (compressed.length >= rawBuffer.length) {
                    return originalSend(body);
                }

                if (!contentType && typeof body === "string") {
                    res.setHeader("Content-Type", body.trimStart().startsWith("<") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8");
                }
                res.setHeader("Vary", "Accept-Encoding");
                res.setHeader("Content-Encoding", encoding);
                res.removeHeader?.("Content-Length");
                return originalSend(compressed);
            } catch {
                return originalSend(body);
            }
        };

        return next();
    };
}

module.exports = {
    selectEncoding,
    createCompressionMiddleware
};
