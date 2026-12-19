<template>
  <ModuleHeader data-testid="task-detail-toolbar">
    <template #leading>
      <Button variant="ghost" size="sm" :aria-label="t('common.back')" @click="emit('back')">
        <ArrowLeft class="mr-1 h-4 w-4" />
        {{ t('common.back') }}
      </Button>
    </template>
    <template #actions>
      <DropdownMenu v-if="viewModel">
        <DropdownMenuTrigger as-child>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="h-8 w-8 rounded-full text-muted-foreground"
            :aria-label="t('task.management.moreActions')"
            data-testid="task-detail-more-actions"
          >
            <MoreHorizontal class="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-44">
          <DropdownMenuItem v-if="viewModel.isActive" @click="emit('pause')">
            <Pause class="mr-2 h-4 w-4 text-muted-foreground" />
            {{ t('task.action.pause') }}
          </DropdownMenuItem>
          <DropdownMenuItem
            v-else-if="!viewModel.isArchived && viewModel.isPaused"
            @click="emit('activate')"
          >
            <Play class="mr-2 h-4 w-4 text-muted-foreground" />
            {{ t('task.action.activate') }}
          </DropdownMenuItem>
          <DropdownMenuItem
            v-if="!viewModel.isArchived && (viewModel.isActive || viewModel.isPaused)"
            @click="emit('abandon')"
          >
            <CircleStop class="mr-2 h-4 w-4 text-muted-foreground" />
            {{ t('task.action.abandon') }}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem class="text-destructive focus:text-destructive" @click="emit('remove')">
            <Trash2 class="mr-2 h-4 w-4" />
            {{ t('common.delete') }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </template>
  </ModuleHeader>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { ArrowLeft, CircleStop, MoreHorizontal, Pause, Play, Trash2 } from '@lucide/vue';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@memoflow/ui-vue-shadcn';
import type { TaskPlanViewModel } from '../types';
import { useTaskUiHost } from '../../task-ui-host';

const taskHost = useTaskUiHost();

const ModuleHeader = taskHost.components['ModuleHeader'];

defineProps<{ viewModel: TaskPlanViewModel | null }>();
const emit = defineEmits<{
  back: [];
  pause: [];
  activate: [];
  abandon: [];
  remove: [];
}>();
const { t } = useI18n();
</script>
