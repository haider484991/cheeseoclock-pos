import { assetLinks } from '@/lib/app-facts';

/**
 * Android App Links (launch decision D9): lets the shop's Android app (net.cheeseoclock.app) open
 * https://www.cheeseoclock.net/r/<code> links itself. The SHA-256 fingerprints of the app's signing certificates
 * come from the Worker setting ANDROID_APP_CERT_SHA256 (comma-separated; Play's app signing key and the upload key);
 * unset, the list is empty and Android verifies nothing (the links open this website, as before).
 *
 * Read per request (the setting lives on the Worker, not in the build). Served from www without a redirect, as
 * Android's check needs.
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json(assetLinks(process.env['ANDROID_APP_CERT_SHA256']), {
    headers: { 'Cache-Control': 'public, max-age=300' },
  });
}
