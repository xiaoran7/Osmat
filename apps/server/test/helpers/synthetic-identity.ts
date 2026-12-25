/**
 * Shared test helper for generating syntactically and cryptographically valid
 * `agenthub-runner` DeviceIdentity JSON payloads (`vendor/agenthub/crates/runner/src/device.rs`).
 * Author: Tanner
 */
import { createHash, generateKeyPairSync } from 'node:crypto';

export interface SyntheticRunnerIdentity {
  version: number;
  device_id: string;
  public_key: string;
  private_key: string;
  created_at: string;
}

export function makeSyntheticRunnerIdentity(): SyntheticRunnerIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubDer = publicKey.export({ format: 'der', type: 'spki' });
  const rawPriv = privDer.subarray(privDer.length - 32);
  const rawPub = pubDer.subarray(pubDer.length - 32);
  return {
    version: 1,
    device_id: `dev_${createHash('sha256').update(rawPub).digest('hex').slice(0, 32)}`,
    public_key: rawPub.toString('hex'),
    private_key: rawPriv.toString('hex'),
    created_at: new Date().toISOString(),
  };
}
