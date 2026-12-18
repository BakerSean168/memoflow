<script setup lang="ts">
/**
 * MobileShell（Issue #1685 slice 1）— 窄屏最小占位壳。
 *
 * 本切片只负责证明分流与根路由映射：底部三入口（我 / AI 对话 / 业务）、
 * Home 内容、「我」页面与 AI 引导页各自在后续切片落地。这里只提供：
 * - 独占内容区（模块深链直接渲染业务路由）；
 * - 由当前 URL 推导的选中分节骨架（`data-mobile-section`）。
 *
 * 桌面壳的 WindowHeader、BusinessPanel、ShellAccountMenu、分栏拖柄和切换
 * 按钮都不在此挂载，因此它们的壳同步、快捷键与根路由恢复不会在手机上运行。
 */
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { resolveMobileSection } from './shell-fork';

const route = useRoute();
const section = computed(() => resolveMobileSection(route.path, route.query));
</script>

<template>
  <div
    class="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    data-testid="mobile-shell"
    :data-mobile-section="section"
  >
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <router-view />
    </div>
  </div>
</template>
