import * as SecureStore from 'expo-secure-store';

const KEY = 'restaurant-pos-connection';
const PENDING = 'restaurant-pos-pending';
export const readConnection = async () => JSON.parse(await SecureStore.getItemAsync(KEY) || 'null');
export const saveConnection = (c) => SecureStore.setItemAsync(KEY, JSON.stringify(c));
export const readPending = async () => JSON.parse(await SecureStore.getItemAsync(PENDING) || 'null');
export const savePending = (p) => p ? SecureStore.setItemAsync(PENDING, JSON.stringify(p)) : SecureStore.deleteItemAsync(PENDING);
export async function forgetConnection() {
  await SecureStore.deleteItemAsync(KEY);
  await SecureStore.deleteItemAsync(PENDING);
}
export function serverUrl(ip, port) {
  const host = ip.trim();
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.split('.').some((v) => Number(v) > 255)) throw new Error('Enter the server IPv4 address, such as 192.168.1.10');
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('Enter a port between 1 and 65535');
  return `http://${host}:${n}`;
}
export async function request(connection, method, path, body, requestId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(connection.url + path, {
      method, signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(connection.token ? { 'X-Device-Token': connection.token } : {}), ...(requestId ? { 'X-Request-ID': requestId } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) { const error = new Error(data.error || `Request failed (${response.status})`); error.status = response.status; throw error; }
    return data;
  } catch (e) {
    if (e.status) throw e;
    throw new Error('Cannot reach the POS server. Check Wi-Fi, the PC, IP address and port.');
  } finally { clearTimeout(timeout); }
}
