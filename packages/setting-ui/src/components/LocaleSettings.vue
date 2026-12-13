<template>
  <SettingsSection :title="t('setting.locale.title')" test-id="locale-settings-section">
    <div class="divide-y divide-[hsl(var(--border-subtle)/0.62)]">
      <SettingsPropertyRow :label="t('setting.locale.language')" html-for="language-select">
        <Select
          :model-value="modelValue.language"
          @update:model-value="
            (value) =>
              emit('update:modelValue', {
                ...modelValue,
                language: LocaleIdSchema.parse(
                  settingUiHost.normalizeSelectString(value) ?? modelValue.language,
                ),
              })
          "
        >
          <SelectTrigger id="language-select" class="w-full">
            <SelectValue :placeholder="t('setting.locale.languagePlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in languageOptions" :key="option.value" :value="option.value">
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </SettingsPropertyRow>

      <SettingsPropertyRow :label="t('setting.locale.timezone')" html-for="timezone-select">
        <Select
          :model-value="modelValue.timeZone"
          @update:model-value="
            (value) =>
              emit('update:modelValue', {
                ...modelValue,
                timeZone: TimeZoneIdSchema.parse(
                  settingUiHost.normalizeSelectString(value) ?? modelValue.timeZone,
                ),
              })
          "
        >
          <SelectTrigger id="timezone-select" class="w-full">
            <SelectValue :placeholder="t('setting.locale.timezonePlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in timezoneOpts" :key="option.value" :value="option.value">
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </SettingsPropertyRow>

      <SettingsPropertyRow :label="t('setting.locale.dateFormat')" html-for="date-style-select">
        <Select
          :model-value="modelValue.dateStyle"
          @update:model-value="
            (value) =>
              emit('update:modelValue', {
                ...modelValue,
                dateStyle: DateStyleSchema.parse(
                  settingUiHost.normalizeSelectString(value) ?? modelValue.dateStyle,
                ),
              })
          "
        >
          <SelectTrigger id="date-style-select" class="w-full">
            <SelectValue :placeholder="t('setting.locale.dateFormatPlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in dateStyleOpts" :key="option.value" :value="option.value">
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </SettingsPropertyRow>

      <SettingsPropertyRow :label="t('setting.locale.timeFormat')" html-for="time-style-select">
        <Select
          :model-value="modelValue.timeStyle"
          @update:model-value="
            (value) =>
              emit('update:modelValue', {
                ...modelValue,
                timeStyle: TimeStyleSchema.parse(
                  settingUiHost.normalizeSelectString(value) ?? modelValue.timeStyle,
                ),
              })
          "
        >
          <SelectTrigger id="time-style-select" class="w-full">
            <SelectValue :placeholder="t('setting.locale.timeFormatPlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in timeStyleOpts" :key="option.value" :value="option.value">
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </SettingsPropertyRow>

      <SettingsPropertyRow :label="t('setting.locale.weekStartsOn')" html-for="week-start-select">
        <Select
          :model-value="String(modelValue.weekStartsOn)"
          @update:model-value="
            (value) => {
              const normalized = settingUiHost.normalizeSelectString(value);
              if (normalized !== null) {
                emit('update:modelValue', {
                  ...modelValue,
                  weekStartsOn: WeekStartsOnSchema.parse(Number(normalized)),
                });
              }
            }
          "
        >
          <SelectTrigger id="week-start-select" class="w-full">
            <SelectValue :placeholder="t('setting.locale.weekStartsOnPlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="option in weekStartOpts"
              :key="option.value"
              :value="String(option.value)"
            >
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </SettingsPropertyRow>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { createTimeFacade } from '@memoflow/time';
import { useI18n } from 'vue-i18n';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@memoflow/ui-vue-shadcn';
import { settingUiHost } from '../setting-ui-host';

const { SettingsPropertyRow, SettingsSection } = settingUiHost.components;
import {
  DateStyleSchema,
  LocaleIdSchema,
  TimeStyleSchema,
  WeekStartsOnSchema,
  type PresentationPreferences,
  type RegionalPreferences,
} from '@memoflow/setting-contracts';
import { TimeZoneIdSchema } from '@memoflow/shared-primitives';

type DateStyle = RegionalPreferences['dateStyle'];
type TimeStyle = RegionalPreferences['timeStyle'];
type Weekday = RegionalPreferences['weekStartsOn'];

export type CanonicalLocaleSettings = RegionalPreferences & {
  language: PresentationPreferences['language'];
};

const { t } = useI18n();
const props = defineProps<{ modelValue: CanonicalLocaleSettings }>();
const emit = defineEmits<{ 'update:modelValue': [value: CanonicalLocaleSettings] }>();

const languageOptions = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en-US' },
];

const timezoneOpts = computed<Array<{ label: string; value: RegionalPreferences['timeZone'] }>>(
  () => {
    const options = [
      { label: 'UTC', value: TimeZoneIdSchema.parse('UTC') },
      { label: t('setting.locale.tzBeijing'), value: TimeZoneIdSchema.parse('Asia/Shanghai') },
      { label: t('setting.locale.tzTokyo'), value: TimeZoneIdSchema.parse('Asia/Tokyo') },
      { label: t('setting.locale.tzNewYork'), value: TimeZoneIdSchema.parse('America/New_York') },
    ];
    // The current (possibly device/imported) zone must always be selectable;
    // a missing option renders blank and invites an accidental UTC overwrite.
    const current = props.modelValue.timeZone;
    if (!options.some((option) => option.value === current)) {
      options.push({ label: current, value: current });
    }
    return options;
  },
);

// One stable instant makes the formats comparable; use the same facade as product dates.
const sampleInstant = Date.UTC(2026, 8, 23, 13, 45);
const previewTime = computed(() =>
  createTimeFacade({
    context: { timeZone: props.modelValue.timeZone, weekStartsOn: props.modelValue.weekStartsOn },
    presentation: {
      locale: props.modelValue.language,
      dateStyle: props.modelValue.dateStyle,
      timeStyle: props.modelValue.timeStyle,
    },
  }),
);
const dateStyleOpts = computed<Array<{ label: string; value: DateStyle }>>(() =>
  (['short', 'medium', 'long'] as const).map((value) => ({
    value,
    label: `${previewTime.value.format.date(sampleInstant, { dateStyle: value })} · ${t(`setting.locale.dateStyles.${value}`)}`,
  })),
);
const timeStyleOpts = computed<Array<{ label: string; value: TimeStyle }>>(() =>
  (['24h', '12h'] as const).map((value) => ({
    value,
    label: `${previewTime.value.format.hm(sampleInstant, { timeStyle: value })} · ${t(`setting.locale.time${value}`)}`,
  })),
);

const weekStartOpts = computed<Array<{ label: string; value: Weekday }>>(() => [
  { label: t('setting.locale.weekSunday'), value: 0 },
  { label: t('setting.locale.weekMonday'), value: 1 },
  { label: t('setting.locale.weekSaturday'), value: 6 },
]);
</script>
