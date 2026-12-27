<script setup lang="ts">
/**
 * App.vue - 应用根组件
 *
 * 全局四大金刚：
 * 1. 视图层 (router-view)
 * 2. 全局通知 / 确认系统 (Toaster, GlobalConfirmDialog)
 * 3. 全局辅助交互 (GlobalCommandPalette, GlobalSheet, GlobalProgressBar)
 * 4. 错误兜底系统 (GlobalErrorBoundary)
 */
import { defineAsyncComponent, provide } from 'vue';
import { Toaster } from '@memoflow/ui-vue-shadcn/components/ui/sonner';
import { TooltipProvider } from '@memoflow/ui-vue-shadcn/components/ui/tooltip';
import {
  GlobalErrorBoundary,
  GlobalProgressBar,
  useLocaleSync,
  usePresentationBootstrap,
  useThemeSync,
} from '@memoflow/app-vue/web-shell-core';
import { GlobalOverlays } from '@memoflow/app-vue/web-overlays';
import { getWebRuntime, isGuestRuntime } from './platform/mobile/runtime';

provide('memoflow.aiControlsAvailable', false);
if (getWebRuntime().mode === 'web') {
  provide(
    'memoflow.browserT3',
    defineAsyncComponent(() => import('./BrowserT3.vue')),
  );
}

useThemeSync();
useLocaleSync();
if (!isGuestRuntime()) {
  usePresentationBootstrap();
}
</script>

<template>
  <TooltipProvider :delay-duration="300">
    <!-- Progress bar — always on top -->
    <GlobalProgressBar />

    <!-- Error boundary wraps the entire view -->
    <GlobalErrorBoundary>
      <router-view />
    </GlobalErrorBoundary>

    <!-- Global overlays -->
    <Toaster position="top-right" :duration="3000" rich-colors />
    <GlobalOverlays />
  </TooltipProvider>
</template>

<style>
:root {
  color-scheme: light dark;
}
</style>
