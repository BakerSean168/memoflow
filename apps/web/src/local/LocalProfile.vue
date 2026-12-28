<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import { Laptop, Folder, Pencil, RefreshCw, Search, ShieldCheck } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { Input } from '@memoflow/ui-vue-shadcn/components/ui/input';
import { useLocalProfile, loopbackTransport } from './client';
import { device, faults, profile } from './protocol';

const {
  state,
  query,
  matches,
  draft,
  notice,
  busy,
  confirm,
  refresh,
  edit,
  save,
  disconnect,
  simulate,
} = useLocalProfile(loopbackTransport);
const capabilities = [
  ['Vault', '请在桌面端绑定和访问知识库'],
  ['文件选择', '请在桌面端导入文件'],
  ['系统通知', '仅显示本页操作结果'],
  ['全局快捷键', '仅支持页内键盘操作'],
  ['托盘', '用标签页或浏览器窗口切换'],
  ['AI', '请从 Web 另行配对已授权的桌面端'],
  ['设置', '请在桌面端管理真实 Profile'],
];
let timer: number;
onMounted(() => {
  window.addEventListener('pagehide', disconnect);
  timer = window.setInterval(() => void refresh(), 5000);
});
onUnmounted(() => {
  window.removeEventListener('pagehide', disconnect);
  window.clearInterval(timer);
  disconnect();
});
</script>

<template>
  <header>
    <img src="/icon-192.png" width="36" height="36" alt="" />
    <strong>知行 MemoFlow</strong>
    <span>本机模式演示</span>
    <a href="/auth">返回 Web 登录 ↗</a>
  </header>
  <main>
    <div class="heading">
      <h1>本机工作区</h1>
      <p>仅使用内存示例数据（fixture），服务重启即清空。请勿输入真实信息。</p>
    </div>
    <div class="layout">
      <section>
        <div class="row">
          <h2>连接目标</h2>
          <strong role="status" :class="{ online: state === 'connected' }">
            {{ state === 'idle' ? '未连接' : state === 'connected' ? '已连接' : faults[state][0] }}
          </strong>
        </div>
        <div class="target">
          <div><Laptop :size="20" />设备 <b>{{ device }}</b></div>
          <div><Folder :size="20" />Profile <b>{{ profile }}</b></div>
        </div>
        <template v-if="state !== 'connected'">
          <p v-if="state !== 'idle'" role="alert">{{ faults[state][1] }}</p>
          <p v-if="draft">本页已暂存草稿。重新授权后先核对保存结果，断开将清除草稿。</p>
          <p>
            <ShieldCheck :size="18" /> 仅授权此标签页查看和重命名示例任务，最长 15
            分钟。云端登录不会授予本机权限。
          </p>
          <div class="actions">
            <Button class="primary" :disabled="busy" @click="confirm">
              {{ busy ? '正在连接…' : state === 'idle' ? '确认目标并授权连接' : '重试并重新授权' }}
            </Button>
            <Button v-if="state !== 'idle' || busy" @click="disconnect">断开连接</Button>
          </div>
        </template>
        <template v-else>
          <div class="row">
            <h2>示例任务</h2>
            <Button :disabled="busy" @click="refresh"><RefreshCw :size="15" />刷新</Button>
          </div>
          <label
            ><Search :size="17" /><Input
              v-model="query"
              type="search"
              placeholder="查找任务"
              aria-label="查找任务"
          /></label>
          <p v-if="!matches.length">没有匹配的任务。</p>
          <div v-for="task in matches" :key="task.id" class="row task">
            <span>{{ task.name }}</span>
            <Button v-if="!draft" :disabled="busy" @click="edit(task)">
              <Pencil :size="14" />编辑
            </Button>
          </div>
          <form v-if="draft" @submit.prevent="save">
            <label
              >任务名称<Input
                v-model="draft.name"
                aria-label="任务名称"
                maxlength="100"
                :disabled="busy"
                required
            /></label>
            <div class="actions">
              <Button type="submit" class="primary" :disabled="busy || !draft.name.trim()"
                >保存</Button
              >
              <Button
                type="button"
                :disabled="busy"
                @click="
                  draft = undefined;
                  notice = '';
                "
              >
                取消编辑
              </Button>
            </div>
          </form>
          <p role="status">{{ notice }}</p>
          <Button @click="disconnect">{{ draft ? '放弃草稿并断开' : '断开连接' }}</Button>
          <details>
            <summary>模拟连接故障</summary>
            <p>锁定与撤权将使所有演示标签失效，清除未保存编辑。</p>
            <div class="actions">
              <Button
                v-for="(fault, code) in faults"
                :key="code"
                :disabled="busy"
                @click="simulate(code)"
              >
                {{ fault[0] }}
              </Button>
            </div>
          </details>
        </template>
      </section>
      <aside>
        <h2>浏览器能力</h2>
        <dl>
          <div v-for="[name, description] in capabilities" :key="name">
            <dt>{{ name }}</dt>
            <dd>{{ description }}</dd>
          </div>
        </dl>
        <p>可尝试从浏览器菜单安装。若无法安装，请继续使用普通标签页。</p>
      </aside>
    </div>
  </main>
</template>

<style scoped>
:global(body) {
  margin: 0;
  background: #121417;
  color: #f4f4f5;
  font:
    14px/1.65 system-ui,
    sans-serif;
  color-scheme: dark;
}
header,
.row,
.target div,
label,
.actions,
button {
  display: flex;
  align-items: center;
  gap: 10px;
}
header {
  padding: 14px 5vw;
  border-bottom: 1px solid #303338;
  background: #181a1f;
  flex-wrap: wrap;
}
header span {
  font-size: 12px;
  color: #ffca72;
  border: 1px solid #775c2f;
  padding: 2px 8px;
  border-radius: 6px;
}
a {
  margin-left: auto;
  color: #d8dbe1;
  text-decoration: none;
}
main {
  max-width: 996px;
  margin: 6vh auto;
  padding: 0 5vw 32px;
}
h1,
h2,
p,
dl,
dd {
  margin: 0;
}
h1 {
  font-size: 28px;
  letter-spacing: 0.02em;
}
h2 {
  font-size: 17px;
}
p,
dd,
.target {
  color: #b8bcc5;
}
p {
  margin: 12px 0;
}
.heading p {
  margin: 4px 0 26px;
}
.layout {
  display: grid;
  grid-template-columns: 1.55fr 1fr;
  gap: 22px;
  align-items: start;
}
section,
aside {
  background: #1c1f24;
  border: 1px solid #33363d;
  border-radius: 16px;
  padding: 24px;
  min-width: 0;
}
.row {
  justify-content: space-between;
}
.row strong {
  color: #ffca72;
}
.row strong:before {
  content: '●';
  margin-right: 6px;
  font-size: 11px;
}
.row .online {
  color: #77dfb4;
}
.target {
  margin: 20px 0;
  padding: 12px 16px;
  background: #14161a;
  border-radius: 10px;
}
.target div {
  padding: 6px 0;
}
b {
  margin-left: auto;
  color: #eee;
  font-weight: 500;
}
svg {
  flex-shrink: 0;
  vertical-align: middle;
}
p svg {
  color: #77dfb4;
}
.actions {
  flex-wrap: wrap;
  margin-top: 18px;
}
button,
input {
  color: inherit;
  font: inherit;
  border: 1px solid #42464f;
  background: transparent;
  border-radius: 8px;
  padding: 7px 12px;
}
button,
summary {
  cursor: pointer;
}
button:hover:not(:disabled),
a:hover,
summary:hover {
  color: #ffca72;
  border-color: #ffca72;
}
button:disabled {
  opacity: 0.55;
  cursor: wait;
}
button.primary {
  color: #241800;
  font-weight: 600;
  background: #f5aa28;
  border-color: transparent;
  padding: 9px 18px;
}
button.primary:hover:not(:disabled) {
  background: #ffca72;
  color: #241800;
}
label {
  margin: 14px 0;
}
input {
  flex: 1;
  min-width: 0;
  background: #14161a;
}
.task {
  overflow-wrap: anywhere;
  padding: 10px 0;
  border-bottom: 1px solid #33363d;
}
.task button {
  flex-shrink: 0;
  font-size: 13px;
}
details,
dl {
  margin-top: 18px;
}
summary {
  color: #b8bcc5;
}
dl div {
  display: grid;
  grid-template-columns: 90px 1fr;
  padding: 10px 0;
  border-bottom: 1px solid #33363d;
}
aside p {
  font-size: 13px;
  margin: 18px 0 0;
}
[role='alert'] {
  color: #ffca72;
}
@media (max-width: 800px) {
  .layout {
    grid-template-columns: 1fr;
  }
  main {
    margin-top: 24px;
  }
  section,
  aside {
    padding: 16px;
  }
  header {
    font-size: 13px;
  }
}
</style>
