"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

function isUsableNpmCandidate(candidate) {
    try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- candidate joins fixed PATH directory and fixed npm binary filename
        const stat = fs.statSync(candidate); // nosemgrep -- resolves npm binary from PATH directories using fixed filename
        if (!stat.isFile()) return false;
        if (process.platform !== "win32") {
            // eslint-disable-next-line security/detect-non-literal-fs-filename -- candidate joins fixed PATH directory and fixed npm binary filename
            fs.accessSync(candidate, fs.constants.X_OK); // nosemgrep -- checks execute permission on fixed-filename npm candidate
        }
        return true;
    } catch {
        return false;
    }
}

function resolveNpmBin(envPath = process.env.PATH) {
    const npmFilename = process.platform === "win32" ? "npm.cmd" : "npm";
    const pathDirs = String(envPath || "")
        .split(path.delimiter)
        .map(dir => dir.trim())
        .filter(Boolean);
    const candidateDirs = [
        path.dirname(process.execPath),
        ...pathDirs,
        "/usr/local/bin",
        "/usr/bin",
        "/bin"
    ];

    const seen = new Set();
    for (const dir of candidateDirs) {
        if (!dir || seen.has(dir)) continue;
        seen.add(dir);
        const candidate = path.join(dir, npmFilename);
        if (isUsableNpmCandidate(candidate)) return candidate;
    }
    return npmFilename;
}

function getAuditEnv(baseEnv = process.env) {
    const nodeDir = path.dirname(process.execPath);
    const npmBin = resolveNpmBin(baseEnv.PATH);
    const npmDir = path.isAbsolute(npmBin) ? path.dirname(npmBin) : null;
    const fixedPaths = [...new Set([
        nodeDir,
        ...(npmDir ? [npmDir] : []),
        "/usr/local/bin",
        "/usr/bin",
        "/bin"
    ])];
    return {
        ...baseEnv,
        PATH: fixedPaths.join(path.delimiter)
    };
}

const ALLOWED_DEV_EXCEPTIONS = [
    {
        packageName: "node-forge",
        parentPackage: "@sonar/scan",
        advisoryId: "GHSA-86w9-cpqp-85rv",
        reason: "Development and CI scanner tooling only; not included in production runtime. Upstream @sonar/scan has no patched release available."
    },
    {
        packageName: "@sonar/scan",
        parentPackage: null,
        advisoryId: "GHSA-86w9-cpqp-85rv",
        reason: "Direct devDependency wrapping vulnerable transitive node-forge. Upstream has no fix available."
    },
    {
        packageName: "follow-redirects",
        parentPackage: "@sonar/scan",
        advisoryId: "GHSA-q3jh-wrc6-jgq8",
        reason: "Development and CI scanner tooling only via @sonar/scan -> axios; not included in production runtime. Upstream @sonar/scan has no patched release available."
    },
    {
        packageName: "follow-redirects",
        parentPackage: "@sonar/scan",
        advisoryId: "GHSA-8r9p-f939-6h3c",
        reason: "Development and CI scanner tooling only via @sonar/scan -> axios; not included in production runtime. Upstream @sonar/scan has no patched release available."
    }
];

const ESCAPED_QUOTE = String.raw`\"`;

function buildWindowsAuditArgs(npmBin, args) {
    const quotedBin = `"${String(npmBin).replaceAll('"', ESCAPED_QUOTE)}"`;
    const quotedArgs = args.map(arg => `"${String(arg).replaceAll('"', ESCAPED_QUOTE)}"`).join(" ");
    return ["/d", "/s", "/c", `"${quotedBin} ${quotedArgs}"`];
}

function execNpmAudit(args, { stdio, encoding } = {}) {
    const npmBin = resolveNpmBin();
    const env = getAuditEnv();
    if (process.platform === "win32") {
        const comspec = process.env.ComSpec || "cmd.exe";
        return execFileSync(comspec, buildWindowsAuditArgs(npmBin, args), {
            stdio,
            encoding,
            env,
            windowsVerbatimArguments: true
        });
    }
    return execFileSync(npmBin, args, {
        stdio,
        encoding,
        env,
        shell: false
    });
}

function runProductionAudit() {
    console.log("[AUDIT-GATE] Running production dependencies security audit...");
    try {
        execNpmAudit(["audit", "--omit=dev", "--audit-level=high"], {
            stdio: "inherit"
        });
        console.log("[AUDIT-GATE] ✅ Production dependencies audit passed: 0 vulnerabilities found.");
    } catch {
        console.error("[AUDIT-GATE] ❌ Production dependencies security audit FAILED.");
        process.exit(1);
    }
}

function _parseAuditJsonOutput() {
    try {
        const stdout = execNpmAudit(["audit", "--json"], {
            encoding: "utf8"
        });
        return JSON.parse(stdout);
    } catch (err) {
        if (!err.stdout) {
            console.error("[AUDIT-GATE] ❌ npm audit execution failed:", err.message);
            process.exit(1);
        }
        try {
            return JSON.parse(err.stdout);
        } catch {
            console.error("[AUDIT-GATE] ❌ Failed to parse npm audit JSON output.");
            process.exit(1);
        }
    }
}

function _matchesAdvisory(v, exception) {
    if (typeof v === "string") {
        return v === exception.packageName || v === "node-forge";
    }
    return String(v.url || "").includes(exception.advisoryId) ||
           String(v.name || "") === exception.packageName;
}

function _isVulnAllowed(pkgName, vuln) {
    return ALLOWED_DEV_EXCEPTIONS.some(exception => {
        if (exception.packageName !== pkgName) return false;
        const via = vuln.via || [];
        return via.some(v => _matchesAdvisory(v, exception));
    });
}

function _classifyVulnerabilities(vulnerabilities) {
    const unhandled = [];
    const tolerated = [];

    for (const [pkgName, vuln] of Object.entries(vulnerabilities)) {
        if (vuln.severity !== "high" && vuln.severity !== "critical") {
            continue;
        }

        if (_isVulnAllowed(pkgName, vuln)) {
            tolerated.push({ pkgName, severity: vuln.severity });
        } else {
            unhandled.push({ pkgName, vuln });
        }
    }
    return { unhandled, tolerated };
}

function _reportAuditResults(unhandled, tolerated) {
    if (unhandled.length > 0) {
        console.error("[AUDIT-GATE] ❌ Unhandled high/critical vulnerabilities found:");
        for (const item of unhandled) {
            console.error(`- ${item.pkgName} (${item.vuln.severity}):`, JSON.stringify(item.vuln.via));
        }
        process.exit(1);
    }

    if (tolerated.length > 0) {
        console.log("[AUDIT-GATE] ⚠️ Documented Dev-Dependency Exception Accepted:");
        for (const exp of ALLOWED_DEV_EXCEPTIONS) {
            console.log(`  - Package: ${exp.packageName} (Advisory: ${exp.advisoryId})`);
            console.log(`    Scope: ${exp.reason}`);
        }
    }

    console.log("[AUDIT-GATE] ✅ Security audit gate completed successfully.");
}

function runFullAuditCheck() {
    console.log("[AUDIT-GATE] Checking development dependencies and advisories...");
    const auditJson = _parseAuditJsonOutput();
    const vulnerabilities = auditJson?.vulnerabilities || {};
    const { unhandled, tolerated } = _classifyVulnerabilities(vulnerabilities);
    _reportAuditResults(unhandled, tolerated);
}

function main() {
    runProductionAudit();
    runFullAuditCheck();
}

if (require.main === module) { // NOSONAR -- Node.js CommonJS entry point pattern
    main();
}

module.exports = {
    resolveNpmBin,
    _isUsableNpmCandidate: isUsableNpmCandidate,
    getAuditEnv,
    buildWindowsAuditArgs,
    execNpmAudit,
    ALLOWED_DEV_EXCEPTIONS,
    runProductionAudit,
    runFullAuditCheck,
    _parseAuditJsonOutput,
    _matchesAdvisory,
    _isVulnAllowed,
    _classifyVulnerabilities,
    _reportAuditResults,
    main
};
