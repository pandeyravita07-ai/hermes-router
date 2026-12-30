/**
 * Hermes Cloudflare AI Gateway — Parallel Race Auto-Fallback Router
 * ($0, No Card, 0 MB Server RAM, NO Dynamic Route UI Needed!)
 */

const MODEL_WAVES = [
  // Wave 1: Top quality + fastest (raced in parallel)
  [
    "google-ai-studio/gemini-3.8-flash",
    "groq/openai/gpt-oss-120b",
    "openrouter/z-ai/glm-5.3:free",
  ],
  // Wave 2: Strong free backups across all your keys
  [
    "google-ai-studio/gemini-3.5-flash-lite",
    "groq/qwen/qwen3.8-27b",
    "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
    "openrouter/google/gemma-4-26b-a4b-it:free",
  ],
  // Wave 3: Last-resort backups (never dead)
  [
    "groq/openai/gpt-oss-20b",
    "openrouter/google/gemma-4-31b-it:free",
    "openrouter/openrouter/free",
    "cohere/command-a-03-2025",
    "workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "workers-ai/@cf/meta/llama-3.1-8b-instruct",
  ],
];

const ALL_MODELS = MODEL_WAVES.flat();

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function raceWave(models, targetUrl, outHeaders, baseBody, errors) {
  const controllers = models.map(() => new AbortController());

  const tasks = models.map(async (model, idx) => {
    const body = JSON.stringify({ ...baseBody, model });
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: outHeaders,
      body,
      signal: controllers[idx].signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      errors.push({ model, status: resp.status, error: errText.slice(0, 160) });
      throw new Error(`${model}: HTTP ${resp.status}`);
    }

    for (let i = 0; i < controllers.length; i++) {
      if (i !== idx) controllers[i].abort();
    }

    return { model, resp };
  });

  return Promise.any(tasks);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (env.PROXY_SECRET) {
      const auth = request.headers.get("Authorization") || "";
      if (auth !== `Bearer ${env.PROXY_SECRET}`) {
        return jsonResp({ error: { message: "Unauthorized proxy token" } }, 401);
      }
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "");

    if (request.method === "GET" && (pathname === "" || pathname === "/health")) {
      return jsonResp({
        status: "ok",
        router: "hermes-cf-parallel-race",
        waves: MODEL_WAVES,
      });
    }

    if (request.method === "GET" && pathname.endsWith("/models")) {
      return jsonResp({
        object: "list",
        data: [
          { id: "hermes-auto", object: "model", owned_by: "cloudflare-gateway" },
          ...ALL_MODELS.map((id) => ({ id, object: "model", owned_by: id.split("/")[0] })),
        ],
      });
    }

    const accountId = env.CF_ACCOUNT_ID;
    const gatewayId = env.CF_GATEWAY_ID;
    if (!accountId || !gatewayId) {
      return jsonResp({ error: { message: "Missing CF_ACCOUNT_ID or CF_GATEWAY_ID" } }, 500);
    }

    const targetUrl = `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/compat/chat/completions`;

    let baseBody;
    try {
      baseBody = await request.json();
    } catch {
      return jsonResp({ error: { message: "Invalid JSON body" } }, 400);
    }

    const outHeaders = new Headers();
    outHeaders.set("Content-Type", "application/json");
    if (env.CF_AIG_TOKEN) {
      outHeaders.set("cf-aig-authorization", `Bearer ${env.CF_AIG_TOKEN}`);
    }

    const errors = [];

    for (const wave of MODEL_WAVES) {
      try {
        const winner = await raceWave(wave, targetUrl, outHeaders, baseBody, errors);
        const respHeaders = new Headers(winner.resp.headers);
        respHeaders.set("Access-Control-Allow-Origin", "*");
        respHeaders.set("X-Hermes-Model", winner.model);
        return new Response(winner.resp.body, {
          status: winner.resp.status,
          headers: respHeaders,
        });
      } catch {
        // Entire wave failed -> try next wave
      }
    }

    return jsonResp(
      { error: { message: "All fallback waves failed", attempts: errors } },
      502
    );
  },
};
