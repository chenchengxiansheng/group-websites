/* ============================================================================
 * 万新官网 · 服务端入口
 * 启动：npm start  →  http://localhost:3001
 * 管理员：animd / animd
 * ========================================================================== */
const express = require('express');
const session = require('express-session');
const cors = require('cors');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const store = require('./src/store');
const ai = require('./src/ai');
const FileStore = require('./src/sessionStore');

const app = express();
const PORT = process.env.PORT || 3001;
const server = http.createServer(app);

/* ------------------------------ 基础中间件 ------------------------------ */
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ extended: true, limit: '60mb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: true }));
app.use('/uploads', express.static(store.UPLOAD_DIR, { maxAge: '7d' }));
/* 接口一律不缓存，避免删除/修改后前端拿到旧数据 */
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store, no-cache, must-revalidate'); res.set('Pragma', 'no-cache'); next(); });

const sessionMiddleware = session({
  name: 'wanxin.sid',
  secret: process.env.SESSION_SECRET || 'wanxin-group-2026-secret-key',
  resave: false,
  saveUninitialized: false,
  store: new FileStore(),
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 }
});
app.use(sessionMiddleware);

/* 请求日志（只记录接口，静态资源跳过） */
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) store.bumpStat('visits');
  next();
});

/* ------------------------------ 路由挂载 ------------------------------ */
app.use('/api', require('./src/routes/auth'));
app.use('/api', require('./src/routes/posts'));
app.use('/api', require('./src/routes/social'));
app.use('/api/work', require('./src/routes/work'));
app.use('/api', require('./src/routes/admin'));
app.use('/api', require('./src/routes/ai'));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.use('/api', (req, res) => res.status(404).json({ success: false, error: '接口不存在', msg: '接口不存在' }));
// SPA 兜底：非 API 路径回首页
app.get(/^\/(?!uploads|api|socket\.io).*/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => {
  console.error('❌ 接口异常', req.method, req.path, err);
  if (res.headersSent) return next(err);
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: '内容过大', msg: '上传内容过大' });
  }
  res.status(500).json({ success: false, error: '服务器内部错误', msg: '服务器内部错误' });
});

/* ------------------------------ Socket.io ------------------------------ */
const io = new Server(server, {
  cors: { origin: true, credentials: true },
  maxHttpBufferSize: 2e6
});
io.engine.use(sessionMiddleware);
store.setIO(io);

const aiCooldown = new Map();
const AI_NAME = store.AI_NAME;

function chatRoomOnline() {
  return store.state.online.size;
}
function broadcastOnline() {
  io.emit('online-count', { online: chatRoomOnline() });
}

io.on('connection', (socket) => {
  const session = socket.request.session;
  const username = session && session.user ? session.user.username : null;
  const u = username ? store.getUser(username) : null;

  if (username && u && !u.banned) {
    socket.data.username = username;
    socket.join('u:' + username);
    const cnt = store.state.online.get(username) || 0;
    store.state.online.set(username, cnt + 1);
    store.state.onlineSince.set(socket.id, { username, at: Date.now() });
    u.lastActive = Date.now();
    broadcastOnline();
  } else if (username && u && u.banned) {
    socket.emit('force-logout', { reason: '账号已被封禁' });
    socket.disconnect(true);
    return;
  }

  socket.emit('session-user', { username: username || null });

  /* ---------- 聊天室发言 ---------- */
  socket.on('chat-message', async (data) => {
    try {
      if (!username || !u) return socket.emit('chat-error', { msg: '请先登录后再发言' });
      if (u.banned) return socket.emit('chat-error', { msg: '账号已被封禁' });
      if (u.mutedUntil > Date.now()) {
        const mins = Math.ceil((u.mutedUntil - Date.now()) / 60000);
        return socket.emit('chat-error', { msg: `你已被禁言，还需 ${mins} 分钟` });
      }

      const raw = String((data && data.text) || '').slice(0, 500);
      if (!raw.trim()) return;

      const mod = store.moderate(raw);
      if (!mod.ok) return socket.emit('chat-error', { msg: '消息包含敏感词，已拦截：' + mod.hit.join('、') });

      const msg = { id: store.uid('m'), user: username, text: mod.text, time: Date.now(), isAI: false, revoked: false };
      store.state.messages.push(msg);
      if (store.state.messages.length > 1500) store.state.messages = store.state.messages.slice(-1500);
      store.save('messages');
      store.bumpStat('messages');
      store.addScore(username, 1, 'chat');
      store.taskEvent(username, 'chat', 1);
      store.taskEvent(username, 'chat1', 1);
      io.emit('chat-message', msg);

      // @ 提及提醒
      (mod.text.match(/@([\u4e00-\u9fa5A-Za-z0-9_-]{2,20})/g) || []).forEach((m) => {
        const target = m.slice(1);
        if (target !== username && target !== 'AI' && store.getUser(target)) {
          store.notify(target, {
            type: 'mention', fromUser: username, title: '聊天室里有人 @ 了你',
            content: mod.text.slice(0, 60), link: 'chat'
          });
          store.emitUser(target, 'chat-mention', { from: username, text: mod.text.slice(0, 80) });
        }
      });

      /* ---------- AI 回复 ---------- */
      if (/@AI/i.test(mod.text)) {
        const question = mod.text.replace(/@AI/ig, '').trim() || '你好';
        const last = aiCooldown.get(username) || 0;
        if (Date.now() - last < 3000) return;
        aiCooldown.set(username, Date.now());

        io.emit('ai-typing', { user: AI_NAME });
        const reply = await ai.chat(username, question, { channel: 'chat' });
        const aiMsg = {
          id: store.uid('m'), user: AI_NAME, text: reply.text, time: Date.now(), isAI: true, revoked: false,
          replyTo: username, intent: reply.intent, source: reply.source
        };
        store.state.messages.push(aiMsg);
        if (store.state.messages.length > 1500) store.state.messages = store.state.messages.slice(-1500);
        store.save('messages');
        io.emit('chat-message', aiMsg);
        store.appendAudit('AI回复', AI_NAME, `回复 ${username}：${question.slice(0, 20)}`);
      }
    } catch (e) {
      console.error('chat-message 异常：', e);
      socket.emit('chat-error', { msg: '消息发送失败，请重试' });
    }
  });

  /* ---------- 单独的 AI 会话（不污染聊天室） ---------- */
  socket.on('ai-chat', async (data) => {
    try {
      if (!username) return socket.emit('ai-error', { msg: '请先登录' });
      if (store.state.meta.aiEnabled === false) return socket.emit('ai-error', { msg: 'AI 助手已被管理员关闭' });
      const text = String((data && data.message) || '').slice(0, 800);
      if (!text.trim()) return;
      socket.emit('ai-typing', { user: AI_NAME });
      const reply = await ai.chat(username, text, { channel: 'socket' });
      socket.emit('ai-reply', {
        reply: reply.text,
        intent: reply.intent,
        intentLabel: reply.intentLabel,
        source: reply.source,
        suggestions: reply.suggestions || [],
        actions: reply.actions || [],
        refs: reply.refs || []
      });
    } catch (e) {
      console.error('ai-chat 异常：', e);
      socket.emit('ai-error', { msg: 'AI 暂时无法回复，请稍后再试' });
    }
  });

  /* ---------- 输入中提示 ---------- */
  socket.on('typing', (data) => {
    if (!username) return;
    socket.broadcast.emit('typing', { user: username, room: (data && data.room) || 'chat' });
  });

  /* ---------- 断开 ---------- */
  socket.on('disconnect', () => {
    if (!username) return;
    const rec = store.state.onlineSince.get(socket.id);
    store.state.onlineSince.delete(socket.id);
    if (rec) {
      const sec = Math.max(0, Math.round((Date.now() - rec.at) / 1000));
      const user = store.getUser(username);
      if (user) {
        user.onlineSeconds = (user.onlineSeconds || 0) + sec;
        const mins = Math.floor(sec / 60);
        if (mins >= 1) store.taskEvent(username, 'online', mins);
        store.save('users');
      }
    }
    const current = store.state.online.get(username) || 0;
    if (current <= 1) store.state.online.delete(username);
    else store.state.online.set(username, current - 1);
    broadcastOnline();
  });
});

/* ------------------------------ 定时任务 ------------------------------ */
// 问答超时退款：7 天未采纳自动退回悬赏
function refundExpiredQuestions() {
  let changed = false;
  store.state.posts.forEach((p) => {
    if (p.type !== 'question' || p.solved || !p.escrow) return;
    if (Date.now() - p.createTime < 7 * 86400000) return;
    const author = store.getUser(p.author);
    if (author) {
      author.score += p.escrow;
      author.level = store.calcLevel(author.score);
      store.save('users');
      store.notify(p.author, {
        type: 'qa', fromUser: 'system', title: '提问超时，悬赏已退回',
        content: `你的提问「${(p.title || p.content).slice(0, 30)}」7 天内无人被采纳，${p.escrow} 积分已退回`,
        relatedId: p.id, link: 'post:' + p.id
      });
    }
    p.escrow = 0;
    changed = true;
  });
  if (changed) store.save('posts');
}
setInterval(refundExpiredQuestions, 10 * 60 * 1000);

// 清理长期未更新任务（每周自动重置由 taskView/taskEntry 懒加载完成）
setInterval(() => {
  const now = Date.now();
  store.state.notifications.forEach((n) => { if (!n.read && now - n.createTime > 60 * 86400000) n.read = true; });
}, 6 * 60 * 60 * 1000);

/* ------------------------------ 启动 ------------------------------ */
store.loadAll();

/* 端口被占用时给出可读提示，并以非零码退出，避免进程僵在原地占着终端 */
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`\n❌ 端口 ${PORT} 已被占用，服务没能启动。`);
    console.error(`   通常是上一次启动的 server.js 还在跑（或者你开了两个终端都在 npm start）。`);
    console.error(`   查占用：netstat -ano | findstr :${PORT}`);
    console.error(`   结束它：taskkill /PID <上面查到的PID> /F`);
    console.error(`   或者换个端口：set PORT=3001 && npm start\n`);
    process.exit(1);
  }
  console.error('❌ 服务启动失败：', err);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`\n✅ 万新官网服务已启动：http://localhost:${PORT}`);
  console.log(`   管理员账号：animd / animd`);
  console.log(`   AI 引擎：${ai.remoteEnabled() ? '远端大模型 ' + (process.env.AI_MODEL || '') : '内置本地引擎'}\n`);
});

process.on('unhandledRejection', (e) => console.error('未处理的 Promise 异常：', e));
process.on('uncaughtException', (e) => {
  console.error('未捕获异常：', e);
  /* 还没真正监听成功就抛异常，说明启动失败，别把进程僵在那 */
  if (!server.listening) process.exit(1);
});


