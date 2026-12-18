<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/AddProviderInstanceWizardSteps.tsx.
import { computed } from 'vue';
import { Check } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import {
  ADD_PROVIDER_WIZARD_STEPS,
  resolveWizardNavigation,
  type WizardNavigation,
} from './add-provider-instance-dialog.logic';

const props = withDefaults(
  defineProps<{
    currentStep: number;
    summaries?: readonly (string | null)[] | undefined;
    instanceIdError: string | null;
    steps?: readonly string[] | undefined;
    identityStep?: number | undefined;
    prerequisite?:
      | {
          readonly step: number;
          readonly error: string | null;
        }
      | undefined;
    disabled?: boolean | undefined;
  }>(),
  {
    summaries: () => [],
    steps: undefined,
    identityStep: undefined,
    prerequisite: undefined,
    disabled: false,
  },
);
const emit = defineEmits<{ navigation: [navigation: WizardNavigation] }>();
const { t } = useI18n();
const stepLabels = computed(() =>
  (props.steps ?? ADD_PROVIDER_WIZARD_STEPS).map((step) =>
    t(`setting.agentInstances.wizardSteps.${step}`, step),
  ),
);

function navigate(requestedStep: number) {
  if (props.disabled) return;
  emit(
    'navigation',
    resolveWizardNavigation(props.currentStep, requestedStep, stepLabels.value.length, {
      instanceIdError: props.instanceIdError,
      ...(props.identityStep === undefined ? {} : { identityStep: props.identityStep }),
      ...(props.prerequisite === undefined ? {} : { prerequisite: props.prerequisite }),
    }),
  );
}
</script>

<template>
  <ol
    class="grid gap-1 rounded-xl bg-muted/40 p-1"
    :style="{ gridTemplateColumns: `repeat(${stepLabels.length}, minmax(0, 1fr))` }"
    :aria-label="t('setting.agentInstances.steps')"
    data-testid="ai-agent-wizard-steps"
  >
    <li v-for="(label, index) in stepLabels" :key="label" class="min-w-0">
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-50"
        :class="
          currentStep === index
            ? 'bg-background font-medium text-foreground ring-1 ring-inset ring-[hsl(var(--border-subtle))]'
            : 'text-muted-foreground hover:bg-background/60'
        "
        :aria-current="currentStep === index ? 'step' : undefined"
        :disabled="disabled"
        @click="navigate(index)"
      >
        <span
          class="grid size-5 shrink-0 place-items-center rounded-full text-xs ring-1"
          :class="
            index < currentStep
              ? 'bg-primary text-primary-foreground ring-primary'
              : index === currentStep
                ? 'bg-primary/10 text-primary ring-primary/50'
                : 'bg-muted text-muted-foreground ring-[hsl(var(--border-subtle))]'
          "
          aria-hidden="true"
          ><Check v-if="index < currentStep" class="size-3.5" /><template v-else>{{
            index + 1
          }}</template></span
        >
        <span class="min-w-0 flex-1">
          <span class="block truncate">{{ label }}</span>
          <span
            v-if="summaries[index]"
            class="block truncate text-xs font-normal text-muted-foreground"
            >{{ summaries[index] }}</span
          >
        </span>
      </button>
    </li>
  </ol>
</template>
