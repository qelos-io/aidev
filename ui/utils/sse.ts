/** Read a server-sent event stream from a `fetch` response (EventSource can't POST). */
export async function readSse(res: Response, onEvent: (name: string, data: string) => void): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let eventName = 'message';
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0 && eventName === 'message') return;
    onEvent(eventName, dataLines.join('\n'));
    eventName = 'message';
    dataLines = [];
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') flush();
      else if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim() || 'message';
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
      nl = buf.indexOf('\n');
    }
  }
  flush();
}
