/** Unavailable native revision evidence and an empty run-job listing. */
import assert from "node:assert/strict";
import { HOSTED_CONTROLLER_PROFILE } from "../../src/contracts/hosted-controller-deployment.ts";

globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  assert.equal(request.method, "GET");
  assert.equal(url.origin, "https://api.github.com");
  assert.ok(
    url.pathname.startsWith(
      "/repos/" + HOSTED_CONTROLLER_PROFILE.repository + "/",
    ),
  );
  if (/\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/.test(url.pathname)) {
    return Promise.resolve(Response.json({ total_count: 0, jobs: [] }));
  }
  return Promise.resolve(new Response(null, { status: 404 }));
};
