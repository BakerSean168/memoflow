<template>
  <div class="goal-timeline-view">
    <div class="timeline-header">
      <h2>{{ goalTitle }} - {{ t('goal.timeline.viewTitle') }}</h2>
      <div class="timeline-stats" v-if="timelineData">
        <span class="stat">
          <strong>{{ timelineData.stats.totalSnapshots }}</strong>
          {{ t('goal.timeline.snapshotCount', { n: '' }).trim() }}
        </span>
        <span class="stat">
          <strong>{{ timelineData.stats.totalChanges }}</strong>
          {{ t('goal.timeline.changeCount', { n: '' }).trim() }}
        </span>
        <span class="stat">
          {{ t('goal.timeline.avgWeightChange') }}
          <strong>{{ timelineData.stats.avgWeightChange.toFixed(1) }}%</strong>
        </span>
      </div>
    </div>

    <!-- 加载状态 -->
    <div v-if="loadingSnapshots" class="loading-state">
      <div class="spinner" />
      <span>{{ t('goal.timeline.loading') }}</span>
    </div>

    <!-- 无数据状态 -->
    <AppEmptyState
      v-else-if="!hasTimeline"
      :icon="History"
      :title="t('goal.timeline.empty')"
      :description="t('goal.timeline.emptyHint')"
      density="inline"
    />

    <!-- 时间线内容 -->
    <template v-else>
      <!-- 时间线控制器 -->
      <TimelineControls
        v-if="timelineData"
        :snapshots="timelineData.snapshots"
        v-model:current-index="currentIndex"
        v-model:is-playing="isPlaying"
        v-model:speed="speed"
        v-model:loop="loop"
        @snapshot-change="handleSnapshotChange"
      />

      <!-- 可视化区域 -->
      <div class="visualization-area">
        <!-- 权重饼图 -->
        <div class="weight-chart">
          <h3>{{ t('goal.timeline.krWeightDistribution') }}</h3>
          <div ref="weightChartRef" class="chart-container" />
        </div>

        <!-- 权重列表 -->
        <div class="weight-list">
          <h3>{{ t('goal.timeline.krDetails') }}</h3>
          <div v-if="currentSnapshot" class="kr-items">
            <div v-for="kr in currentSnapshot.data.keyResults" :key="kr.id" class="kr-item">
              <div class="kr-header">
                <span class="kr-title">{{ kr.title }}</span>
                <span class="kr-weight">{{ kr.weight }}</span>
              </div>
              <div class="kr-progress">
                <div class="progress-bar">
                  <div class="progress-fill" :style="{ width: kr.progress + '%' }" />
                </div>
                <span class="progress-text">{{ kr.progress.toFixed(1) }}%</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 导出按钮 -->
      <div class="export-actions">
        <Button
          type="button"
          variant="ghost"
          class="export-btn h-auto"
          :disabled="exporting"
          @click="exportAsImage"
        >
          <svg viewBox="0 0 24 24" class="btn-icon">
            <path
              d="M19 12v7H5v-7H3v7c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2v-7h-2zm-6 .67l2.59-2.58L17 11.5l-5 5-5-5 1.41-1.41L11 12.67V3h2z"
              fill="currentColor"
            />
          </svg>
          {{ exporting ? t('goal.timeline.exporting') : t('goal.timeline.exportImage') }}
        </Button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { useGoalUiHost } from '../../goal-ui-host';
const goalHost = useGoalUiHost();
const { AppEmptyState } = goalHost.components;
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { useI18n } from 'vue-i18n';
import { History } from '@lucide/vue';
import * as echarts from 'echarts';

const { t } = useI18n();
import type { ECharts } from 'echarts';

import TimelineControls from './TimelineControls.vue';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { useGoalTimeline } from '../../composables/useGoalTimeline';
import { useChartTheme } from '../../utils/chart-theme';
import type { TimelineSnapshot } from '../../utils/goal-timeline';
import type { GoalClientDTO } from '@memoflow/goal-contracts';

// ==================== Props ====================

const props = defineProps<{
  /** 目标数据 */
  goal: GoalClientDTO;
}>();

// ==================== State ====================

const weightChartRef = ref<HTMLDivElement>();
let weightChart: ECharts | null = null;

// Pie slice borders and the exported image backdrop follow the active theme.
const chartTheme = useChartTheme();

const exporting = ref(false);

// ==================== Timeline Logic ====================

const goalRef = computed(() => props.goal);
const {
  timelineData,
  currentSnapshot,
  hasTimeline,
  loadingSnapshots,
  currentIndex,
  isPlaying,
  speed,
  loop,
} = useGoalTimeline(goalRef);

const goalTitle = computed(() => props.goal?.name || t('goal.timeline.untitledGoal'));

// ==================== Methods ====================

function initWeightChart() {
  if (!weightChartRef.value) return;

  weightChart = echarts.init(weightChartRef.value);
  updateWeightChart();
}

function updateWeightChart() {
  if (!weightChart || !currentSnapshot.value) return;

  const snapshot = currentSnapshot.value;
  const data = snapshot.data.keyResults.map((kr) => ({
    name: kr.title,
    value: kr.weight,
  }));

  const option = {
    tooltip: {
      trigger: 'item',
      formatter: '{a} <br/>{b}: {c}% ({d}%)',
    },
    legend: {
      orient: 'vertical',
      left: 'left',
      textStyle: {
        fontSize: 12,
      },
    },
    series: [
      {
        name: t('goal.timeline.weightSeriesName'),
        type: 'pie',
        radius: ['40%', '70%'],
        avoidLabelOverlap: false,
        itemStyle: {
          borderRadius: 8,
          borderColor: chartTheme.value.background,
          borderWidth: 2,
        },
        label: {
          show: true,
          formatter: '{b}: {c}%',
        },
        emphasis: {
          label: {
            show: true,
            fontSize: 14,
            fontWeight: 'bold',
          },
        },
        data,
      },
    ],
    animation: true,
    animationDuration: 500,
  };

  weightChart.setOption(option);
}

function handleSnapshotChange(_snapshot: TimelineSnapshot) {
  updateWeightChart();
}

async function exportAsImage() {
  if (!weightChart) return;

  try {
    exporting.value = true;

    // 获取图表的 base64 数据
    const imageData = weightChart.getDataURL({
      type: 'png',
      pixelRatio: 2,
      backgroundColor: chartTheme.value.background,
    });

    // 创建下载链接
    const link = document.createElement('a');
    link.href = imageData;
    link.download = `${goalTitle.value}-timeline-${Date.now()}.png`;
    link.click();
  } catch (error) {
    console.error('Failed to export image:', error);
  } finally {
    exporting.value = false;
  }
}

// ==================== Watchers ====================

watch(currentSnapshot, () => {
  updateWeightChart();
});

// Re-paint on light/dark or accent changes: the chart reads tokens once per render.
watch(chartTheme, () => {
  updateWeightChart();
});

// ==================== Lifecycle ====================

onMounted(async () => {
  await nextTick();
  initWeightChart();

  // 监听窗口大小变化
  window.addEventListener('resize', handleResize);
});

onUnmounted(() => {
  if (weightChart) {
    weightChart.dispose();
    weightChart = null;
  }
  window.removeEventListener('resize', handleResize);
});

function handleResize() {
  if (weightChart) {
    weightChart.resize();
  }
}
</script>

<style scoped>
.goal-timeline-view {
  padding: 24px;
  background: hsl(var(--muted));
  min-height: 100vh;
}

.timeline-header {
  margin-bottom: 24px;
}

.timeline-header h2 {
  margin: 0 0 12px 0;
  font-size: 24px;
  color: hsl(var(--foreground));
}

.timeline-stats {
  display: flex;
  gap: 24px;
  font-size: 14px;
  color: hsl(var(--muted-foreground));
}

.stat strong {
  color: hsl(var(--success));
}

/* 加载状态 */
.loading-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 60px;
  background: hsl(var(--card));
  border-radius: 8px;
  gap: 16px;
}

.spinner {
  width: 40px;
  height: 40px;
  border: 4px solid hsl(var(--border));
  border-top-color: hsl(var(--success));
  border-radius: 50%;
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* 可视化区域 */
.visualization-area {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 24px;
  margin-top: 24px;
}

.weight-chart,
.weight-list {
  background: hsl(var(--card));
  border-radius: 8px;
  padding: 20px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

.weight-chart h3,
.weight-list h3 {
  margin: 0 0 16px 0;
  font-size: 16px;
  color: hsl(var(--foreground));
}

.chart-container {
  height: 400px;
}

/* 关键结果列表 */
.kr-items {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.kr-item {
  padding: 12px;
  background: hsl(var(--surface));
  border-radius: 6px;
  border-left: 4px solid hsl(var(--success));
}

.kr-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}

.kr-title {
  font-size: 14px;
  font-weight: 500;
  color: hsl(var(--foreground));
}

.kr-weight {
  font-size: 16px;
  font-weight: bold;
  color: hsl(var(--success));
}

.kr-progress {
  display: flex;
  align-items: center;
  gap: 12px;
}

.progress-bar {
  flex: 1;
  height: 8px;
  background: hsl(var(--border));
  border-radius: 4px;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: linear-gradient(90deg, hsl(var(--success)), hsl(var(--success) / 0.8));
  transition: width 0.3s ease;
}

.progress-text {
  font-size: 12px;
  color: hsl(var(--muted-foreground));
  min-width: 45px;
  text-align: right;
}

/* 导出按钮 */
.export-actions {
  margin-top: 24px;
  display: flex;
  justify-content: flex-end;
}

.export-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 20px;
  background: hsl(var(--success));
  color: hsl(var(--success-foreground));
  border: none;
  border-radius: 6px;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.2s ease;
}

.export-btn:hover:not(:disabled) {
  background: hsl(var(--success) / 0.9);
  transform: translateY(-1px);
  box-shadow: 0 4px 8px hsl(var(--success) / 0.3);
}

.export-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.btn-icon {
  width: 20px;
  height: 20px;
}

/* 响应式 */
@media (max-width: 1024px) {
  .visualization-area {
    grid-template-columns: 1fr;
  }
}
</style>
