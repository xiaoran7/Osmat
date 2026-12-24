import { execFile } from 'node:child_process';

export async function runAcpBridgeSequence(
  entryPath: string,
  hubUrl: string,
  requests: Array<{ method: string; params: unknown }>,
  timeout = 7000,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [entryPath],
      {
        env: { ...process.env, OSMAT_LOCAL_HUB_URL: hubUrl, OSMAT_LOCAL_HUB_TOKEN: 'test' },
        timeout,
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    let idx = 0;
    let buf = '';
    const sendNext = (): void => {
      if (idx < requests.length) {
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: idx, ...requests[idx] })}\n`);
      } else {
        child.stdin!.end();
      }
    };
    child.stdout!.on('data', (chunk: Buffer | string) => {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        const parsed = JSON.parse(ln) as { id?: number };
        if (parsed.id === idx) {
          idx += 1;
          sendNext();
        }
      }
    });
    sendNext();
  });
}
