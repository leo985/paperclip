const readline = require("node:readline");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ok: true,
        supportedMethods: message.params.config.supportDeliveryExtensions
          ? ["environmentExecute", "evaluateDeliveryExtension"]
          : ["environmentExecute"],
      },
    });
    return;
  }

  if (method === "environmentExecute") {
    const delayMs = Number(message.params?.delayMs ?? 0);
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "ok\n",
          stderr: "",
        },
      });
    }, delayMs);
    return;
  }

  if (method === "evaluateDeliveryExtension") {
    const { artifact, config, companyId } = message.params;
    if (message.paperclipInvocation?.scope.companyId !== companyId) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32005, message: "Missing company scope" } });
      return;
    }
    const observedVersion = config.policy === "return-stale" ? "obsolete" : artifact.version;
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        status: "passed",
        observedVersion,
        evidence: [{ source: "ci", objectId: "report", version: observedVersion, artifactVersion: observedVersion, observedAt: "2026-12-14T08:00:00Z" }],
        summary: "Passed",
      },
    });
    return;
  }

  if (method === "shutdown") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {},
    });
    setImmediate(() => process.exit(0));
    return;
  }

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32601,
      message: `Unhandled method: ${method}`,
    },
  });
});
