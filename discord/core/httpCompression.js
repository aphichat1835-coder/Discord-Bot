"use strict";

const zlib = require("node:zlib");

const COMPRESSIBLE_CONTENT_TYPE = /^(?:text\/|application\/(?:json|javascript|xml|xhtml\+xml))/i;

function isValidQString(val) {
    if (!val || val.length > 5) return false;
    const dotIdx = val.indexOf(".");
    if (dotIdx < 0) return val === "0" || val === "1";
    const intPart = val.slice(0, dotIdx);
    const fracPart = val.slice(dotIdx + 1);
    if ((intPart !== "0" && intPart !== "1") || fracPart.length < 1 || fracPart.length > 3) return false;
    for (let i = 0; i < fracPart.length; i++) {
        const code = fracPart.codePointAt(i);
        if (code < 48 || code > 57) return false;
    }
    return intPart === "0" || fracPart === "0" || fracPart === "00" || fracPart === "000";
}

function parseQualityValue(params) {
    for (const param of params) {
        const eqIdx = param.indexOf("=");
        if (eqIdx < 0) continue;
        const key = param.slice(0, eqIdx).trim().toLowerCase();
        if (key !== "q") continue;
        const val = param.slice(eqIdx + 1).trim();
        if (!isValidQString(val)) return -1;
        return Number(val);
    }
    return 1;
}

function selectEncoding(acceptEncoding = "") {
    const header = String(acceptEncoding || "").trim().toLowerCase();
    if (!header) return null;

    const scores = new Map();
    for (const rawItem of header.split(",")) {
        const parts = rawItem.split(";").map(p => p.trim()).filter(Boolean);
        if (parts.length === 0) continue;
        const coding = parts[0];
        const q = parseQualityValue(parts.slice(1));
        if (q < 0) continue;
        const prev = scores.get(coding);
        if (prev === undefined || q > prev) {
            scores.set(coding, q);
        }
    }

    const wildcardQ = scores.get("*") ?? 0;
    const gzipQ = scores.has("gzip") ? scores.get("gzip") : wildcardQ;
    const deflateQ = scores.has("deflate") ? scores.get("deflate") : wildcardQ;

    if (gzipQ <= 0 && deflateQ <= 0) return null;
    return gzipQ >= deflateQ ? "gzip" : "deflate";
}

function toCompressibleBuffer(body) {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === "string") return Buffer.from(body, "utf8");
    return null;
}

function compressWithEncoding(rawBuffer, encoding) {
    return encoding === "gzip"
        ? zlib.gzipSync(rawBuffer, { level: 6 })
        : zlib.deflateSync(rawBuffer, { level: 6 });
}

function createCompressionMiddleware({ thresholdBytes = 1024 } = {}) {
    return function compressionMiddleware(req, res, next) {
        if (req.method === "HEAD" || req.path === "/api/events") return next();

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
            if (contentType && !COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
                return originalSend(body);
            }

            const rawBuffer = toCompressibleBuffer(body);
            if (!rawBuffer || rawBuffer.length < thresholdBytes) {
                return originalSend(body);
            }

            try {
                const compressed = compressWithEncoding(rawBuffer, encoding);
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
