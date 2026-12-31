// Checks the `latest.json` that tauri-action left on the (draft) release: every matrix job merges
// their platform into the same asset, so a race can drop one of them. Fails with the list of
// missing platforms and the keys the file has.
//
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, RELEASE_ID (optional), TAG_NAME (fallback lookup),
//      EXPECTED_VERSION, REQUIRED_PLATFORMS (comma-separated, e.g. "windows-x86_64,linux-x86_64").
import process from "node:process";

const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = process.env;
const releaseIdInput = (process.env.RELEASE_ID || "").trim();
const tagName = (process.env.TAG_NAME || "").trim();
const expectedVersion = (process.env.EXPECTED_VERSION || "").trim().replace(/^v/i, "");
const required = (process.env.REQUIRED_PLATFORMS || "").split(",").map((s) => s.trim()).filter(Boolean);
// Updater bundle each platform key must point at.
const expectedSuffix = {
  "linux-x86_64": [".AppImage"],
  "windows-x86_64": [".exe", ".msi"],
  "darwin-aarch64": [".app.tar.gz"],
};

const headers = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "User-Agent": "inkstudio-release-verify",
  "X-GitHub-Api-Version": "2022-11-28",
};

function fail(message) {
  console.log(`::error title=latest.json::${message.replace(/\n/g, "%0A")}`);
  process.exit(1);
}

async function api(path, extraHeaders = {}) {
  const res = await fetch(`https://api.github.com${path}`, { headers: { ...headers, ...extraHeaders } });
  if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  return res;
}

async function findRelease() {
  if (releaseIdInput) return (await api(`/repos/${repo}/releases/${releaseIdInput}`)).json();
  // Drafts are not served by /releases/tags/{tag}: page through the list instead.
  for (let page = 1; page <= 10; page++) {
    const list = await (await api(`/repos/${repo}/releases?per_page=100&page=${page}`)).json();
    const hit = list.find((r) => r.tag_name === tagName);
    if (hit) return hit;
    if (list.length < 100) break;
  }
  fail(`No release (draft included) with tag ${tagName} in ${repo}.`);
}

(async () => {
  if (!token || !repo || required.length === 0 || (!releaseIdInput && !tagName)) {
    fail("Missing GITHUB_TOKEN, GITHUB_REPOSITORY, REQUIRED_PLATFORMS or RELEASE_ID/TAG_NAME.");
  }
  const release = await findRelease();
  console.log(`Release ${release.id} (${release.tag_name}, draft=${release.draft}), ${release.assets.length} assets`);
  const asset = release.assets.find((a) => a.name === "latest.json");
  if (!asset) fail(`latest.json is not among the assets: ${release.assets.map((a) => a.name).join(", ")}`);

  // Draft assets have no public download URL; the API serves the bytes.
  const raw = await (await api(`/repos/${repo}/releases/assets/${asset.id}`, { Accept: "application/octet-stream" })).text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    fail(`latest.json is not valid JSON: ${err.message}`);
  }
  const platforms = json.platforms || {};
  const keys = Object.keys(platforms).sort();
  console.log(`latest.json version=${json.version} platforms: ${keys.join(", ") || "(none)"}`);

  const problems = [];
  if (expectedVersion && String(json.version || "").replace(/^v/i, "") !== expectedVersion) {
    problems.push(`version is ${json.version}, expected ${expectedVersion}`);
  }
  const missing = required.filter((p) => !platforms[p]);
  if (missing.length) problems.push(`missing platform(s): ${missing.join(", ")}`);
  for (const p of required.filter((k) => platforms[k])) {
    const { signature, url } = platforms[p];
    if (!signature || !String(signature).trim()) problems.push(`${p}: empty signature`);
    if (!url) problems.push(`${p}: no url`);
    const suffixes = expectedSuffix[p];
    if (url && suffixes && !suffixes.some((s) => decodeURIComponent(url).endsWith(s))) {
      problems.push(`${p}: url ${url} is not one of ${suffixes.join(" / ")}`);
    }
    console.log(`  ${p}: ${url}`);
  }
  if (problems.length) {
    fail(`${problems.join("\n")}\nKeys in latest.json: ${keys.join(", ") || "(none)"}\n` +
      "Re-run the publish-tauri job of the missing platform: it merges itself back into latest.json.");
  }
  console.log(`latest.json has all of: ${required.join(", ")}`);
})().catch((err) => fail(String(err && err.stack ? err.stack : err)));
