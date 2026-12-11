/* UAS CONTROL CENTER · AT32 通訊（階段一：連線、心跳、斷線判定、狀態同步）
   以一般 <script> 載入在塔台主程式「之後」，直接使用塔台的 S、OPEN_ST、cap()、now()、toast()，不改動任何既有函式。
   需要 Chrome / Edge，且網址為 https 或 localhost。 */
(() => {
const BAUD = 115200, HB_MS = 1000, DEAD_MS = 3000, MAXBUF = 256;
const A = { port: null, reader: null, writer: null, loop: null, run: false, want: false, seq: 0, lastRx: 0, fw: '',
            needSync: true, bad: 0, sent: {}, log: [], hw: '', buf: '', ticks: 0, prev: '', info: '' };
const $e = id => document.getElementById(id), enc = new TextEncoder(), dec = new TextDecoder();

/* ---- 協定：TYPE,欄位*HH\n ，HH = * 之前所有字元的 XOR ---- */
const cs = s => { let x = 0; for (const b of enc.encode(s)) x ^= b; return x.toString(16).toUpperCase().padStart(2, '0'); };
const frame = body => body + '*' + cs(body) + '\n';
function parse(line) {
  const i = line.lastIndexOf('*');
  if (i < 0 || line.length - i !== 3 || !/^[0-9A-Fa-f]{2}$/.test(line.slice(i + 1))) return { err: 'FORMAT' };
  const body = line.slice(0, i);
  return cs(body) === line.slice(i + 1).toUpperCase() ? { body } : { err: 'CHECKSUM' };
}
const levelOf = pct => pct >= 100 ? 3 : pct >= 80 ? 2 : pct >= 60 ? 1 : 0;   // 等級門檻 60 / 80 / 100
const state = () => !A.port ? 'OFF' : !A.lastRx ? 'WAIT' : (now() - A.lastRx < DEAD_MS ? 'ON' : 'LOST');

const log = (d, t) => { A.log.push(new Date().toLocaleTimeString('zh-TW', { hour12: false }) + ' ' + d + ' ' + t); if (A.log.length > 40) A.log.shift(); drawPanel(); };
function send(body) {
  if (!A.writer) return false;
  const f = frame(body); log('TX', f.trim());
  A.writer.write(enc.encode(f)).catch(e => { toast('AT32 寫入失敗：' + e.message); close(false); });
  return true;
}

/* ---- 接收：只有「檢查碼正確且類型已知」的訊息能刷新連線時間 ---- */
function onLine(line) {
  const r = parse(line);
  if (r.err) { A.bad++; log('RX✗', line + '  (' + r.err + ')'); return; }
  const f = r.body.split(','), t = f[0];
  if (!['HEARTBEAT', 'SYSTEM_READY', 'ACK', 'ERR', 'HARDWARE_STATUS'].includes(t)) { A.bad++; log('RX✗', line + '  (UNKNOWN_TYPE)'); return; }
  log('RX', line);
  A.lastRx = now();
  if (t === 'SYSTEM_READY') { A.fw = f[1] || ''; A.needSync = true; }      // AT32 剛開機或重新連線：要重送完整狀態
  if (t === 'HARDWARE_STATUS') A.hw = r.body;
}

/* ---- 由塔台實際資料產生狀態；只在內容改變時才送，重新同步時全部重送 ---- */
function pushState() {
  const pend = Math.min(9999, S.apps.filter(a => OPEN_ST.includes(a.status)).length);
  const sub = Math.min(pend, S.apps.filter(a => a.status === 'SUBMITTED').length);
  const c = cap(), pct = Math.max(0, Math.min(100, Math.round(Number.isFinite(c.p) ? c.p * 100 : 0)));
  for (const b of ['TASK_COUNT,' + pend + ',' + sub, 'AIRSPACE_LOAD,' + pct + ',' + levelOf(pct)]) {
    const k = b.split(',')[0];
    if (A.sent[k] !== b && send(b)) A.sent[k] = b;
  }
}

function tick() {
  if (!A.port) return;
  send('HEARTBEAT,' + (++A.seq));
  const s = state();
  if (s === 'ON') { if (A.needSync || A.prev !== 'ON') { A.sent = {}; A.needSync = false; } pushState(); }
  if (s === 'LOST' && A.prev !== 'LOST') toast('AT32 通訊中斷：超過 3 秒沒有收到有效回應');
  if (++A.ticks % 5 === 0) send('HW_QUERY');
  A.prev = s; render();
}

/* ---- Web Serial ---- */
async function open(port) {
  await port.open({ baudRate: BAUD });
  Object.assign(A, { port, run: true, writer: port.writable.getWriter(), lastRx: 0, needSync: true, buf: '', prev: '', sent: {}, info: JSON.stringify(port.getInfo()) });
  A.timer = setInterval(tick, HB_MS);
  A.loop = (async () => {
    while (port.readable && A.run) {
      A.reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await A.reader.read();
          if (done) break;
          A.buf += dec.decode(value, { stream: true });
          let k;
          while ((k = A.buf.search(/[\r\n]/)) >= 0) { const l = A.buf.slice(0, k).trim(); A.buf = A.buf.slice(k + 1); if (l) onLine(l); }
          if (A.buf.length > MAXBUF) A.buf = '';       // 沒有換行的過長資料視為無效並丟棄
        }
      } catch (e) { if (A.run) log('ERR', '讀取錯誤：' + e.message); }
      finally { A.reader.releaseLock(); }
    }
    if (A.run) { toast('AT32 序列埠已中斷（可能被拔除）'); setTimeout(() => close(false), 0); }
  })();
  tick();
}
async function connect() {
  if (!('serial' in navigator)) return toast('此瀏覽器不支援 Web Serial：請用 Chrome 或 Edge，且網址要是 https 或 localhost');
  try { A.want = true; await open(await navigator.serial.requestPort()); }
  catch (e) { A.port = null; A.want = false; toast('無法開啟序列埠：' + e.message + '（若 Tera Term 等程式正在使用，請先關閉）'); }
  render();
}
async function close(manual) {
  if (manual) A.want = false;
  A.run = false; clearInterval(A.timer);
  try { await A.reader?.cancel(); } catch {}
  try { await A.loop; } catch {}
  try { A.writer?.releaseLock(); } catch {}
  try { await A.port?.close(); } catch {}
  A.port = A.writer = A.reader = null; A.lastRx = 0; A.prev = ''; render();
}

/* ---- 畫面：標題列狀態與通訊紀錄面板 ---- */
function render() {
  const p = $e('at32pill'), b = $e('at32btn'); if (!p || !b) return;
  const T = { OFF: ['AT32：未連接', ''], WAIT: ['AT32：等待回應…', 'var(--wn)'], ON: ['AT32：已連線' + (A.fw ? ' v' + A.fw : ''), 'var(--ok)'], LOST: ['AT32：通訊中斷', 'var(--cr)'] }[state()];
  p.textContent = T[0]; p.style.color = T[1]; p.style.borderColor = T[1];
  p.title = '點擊顯示通訊紀錄｜無效封包 ' + A.bad + ' 筆';
  b.textContent = A.port ? '中斷 AT32' : '連接 AT32';
}
function drawPanel() {
  const d = $e('at32log'); if (!d || d.style.display === 'none') return;
  d.querySelector('pre').textContent = A.log.join('\n'); $e('at32hw').textContent = A.hw ? '最近 ' + A.hw : '尚未收到 HARDWARE_STATUS';
}
function init() {
  const d = document.createElement('div');
  d.id = 'at32log';
  d.style.cssText = 'display:none;position:fixed;right:12px;bottom:12px;width:520px;max-width:calc(100vw - 24px);background:var(--p1);border:1px solid var(--ln);padding:8px;z-index:50';
  d.innerHTML = '<div style="display:flex;gap:6px;margin-bottom:6px"><b>AT32 通訊紀錄</b><span style="flex:1"></span><button class="btn" id="at32q">查詢硬體狀態</button></div>' +
    '<pre style="margin:0;max-height:240px;overflow:auto;font:11px/1.4 ui-monospace,Consolas,monospace;white-space:pre-wrap"></pre><div id="at32hw" style="margin-top:6px;font-size:11px;color:var(--mu)"></div>';
  document.body.append(d);
  $e('at32btn').onclick = () => A.port ? close(true) : connect();
  $e('at32pill').onclick = () => { d.style.display = d.style.display === 'none' ? 'block' : 'none'; drawPanel(); };
  $e('at32q').onclick = () => { if (!send('HW_QUERY')) toast('尚未連接 AT32'); };
  if (navigator.serial) {
    navigator.serial.addEventListener('disconnect', () => { if (A.port) { toast('AT32 已被拔除'); close(false); } });
    navigator.serial.addEventListener('connect', async () => {          // 重新插上同一個裝置：自動重連
      if (!A.want || A.port) return;
      const ps = await navigator.serial.getPorts(), p = ps.find(x => JSON.stringify(x.getInfo()) === A.info);
      if (p) { try { await open(p); } catch {} render(); }
    });
  }
  render();
}
window.AT32 = { send, state, connect, close, log: A.log, _t: { cs, frame, parse, levelOf, onLine, pushState, A } };
init();
})();
