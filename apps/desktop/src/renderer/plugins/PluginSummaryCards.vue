<template>
  <section v-if="loading || cards.length" class="plugin-cards" data-testid="plugin-summary-cards">
    <template v-if="loading">
      <div
        v-for="index in skeletonRows"
        :key="`skeleton-${index}`"
        class="plugin-card plugin-card--skeleton"
        data-testid="plugin-card-skeleton"
        aria-hidden="true"
      />
    </template>
    <template v-else>
      <article
        v-for="view in cards"
        :key="`${keyPrefix}${view.card.id}`"
        class="plugin-card"
        :data-testid="`plugin-card-${view.card.id}`"
        :data-card-kind="view.card.kind"
        :data-card-state="view.state"
      >
        <header class="plugin-card__head">
          <span class="plugin-card__title">{{ view.card.title }}</span>
          <span v-if="view.card.status === 'stale'" class="plugin-card__badge">过期</span>
        </header>

        <p v-if="view.state === 'unavailable'" class="plugin-card__unavailable">暂不可用</p>

        <p
          v-else-if="view.state === 'ready' && view.card.kind === 'link'"
          class="plugin-card__value"
        >
          <RouterLink class="plugin-card__link" :to="view.card.target.route">
            {{ view.value }}
          </RouterLink>
        </p>

        <template v-else-if="view.state === 'ready' && view.card.kind !== 'link'">
          <p class="plugin-card__value">
            <span>{{ view.value }}</span>
            <span v-if="view.card.kind === 'metric'" class="plugin-card__unit">
              {{ view.card.unit }}
            </span>
          </p>
          <p class="plugin-card__label">{{ view.card.label }}</p>
        </template>

        <footer class="plugin-card__meta">
          <span class="plugin-card__source">{{ view.card.sourceRef }}</span>
          <span>{{ asOfText(view.card.asOf) }}</span>
          <span>rev {{ view.card.revision }}</span>
          <span>{{ view.card.status }}</span>
        </footer>
      </article>
    </template>
  </section>
</template>

<script setup lang="ts">
import type { PluginCardView } from '@memoflow/plugin-contracts';

withDefaults(
  defineProps<{
    cards: readonly PluginCardView[];
    loading?: boolean;
    /** Disambiguates identical card ids contributed by different plugins. */
    keyPrefix?: string;
  }>(),
  { loading: false, keyPrefix: '' },
);
const skeletonRows = 2;

/** Timestamps are display-only; keep the host's ISO instant, minus seconds. */
function asOfText(value: string): string {
  return value.slice(0, 16).replace('T', ' ');
}
</script>

<style scoped>
.plugin-cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 16px;
}
.plugin-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius);
  background: hsl(var(--card));
}
.plugin-card--skeleton {
  min-height: 64px;
  opacity: 0.4;
}
.plugin-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.plugin-card__title {
  font-size: 0.875rem;
  font-weight: 500;
}
.plugin-card__badge {
  font-size: 0.75rem;
  opacity: 0.7;
}
.plugin-card__value {
  margin: 0;
  font-size: 1.25rem;
  font-variant-numeric: tabular-nums;
}
.plugin-card__unit {
  margin-left: 4px;
  font-size: 0.875rem;
  opacity: 0.7;
}
.plugin-card__label {
  margin: 0;
  font-size: 0.8125rem;
  opacity: 0.75;
}
.plugin-card__unavailable {
  margin: 0;
  font-size: 0.875rem;
  opacity: 0.7;
}
.plugin-card__link {
  color: hsl(var(--primary));
  text-decoration: underline;
}
.plugin-card__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 0.75rem;
  opacity: 0.6;
}
</style>
