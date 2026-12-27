import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';

export async function desktopPanel(ctx, pkg, checks) {
  const base = ctx.webServer.getOrigin() + '/api/dsh-prompt-custom/';
  const headers = {};
  const probe = await fetch(base + 'config');
  if (probe.status === 401) {
    await probe.body.cancel();
    const secret = randomBytes(32).toString('base64url');
    const desktop = await pkg('dsh-host-authentication-desktop');
    await ctx.plugin(desktop, {readSecret: () => secret});
    const anonymous = await fetch(base + 'config');
    assert.equal(anonymous.status, 401);
    await anonymous.body.cancel();
    headers.cookie = 'dsh-desktop-session=' + secret;
    checks.push('desktop-rejects-unauthenticated-panel-requests');
  }
  return async (route, init = {}, expectedStatus = 200) => {
    const response = await fetch(base + route, {...init, headers: {...init.headers, ...headers}, redirect: 'error'});
    assert.equal(response.status, expectedStatus, route + ' HTTP ' + response.status);
    return response;
  };
}
