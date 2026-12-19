/**
 * AI module barrel — re-exports composables, components, and router.
 *
 * @module modules/ai
 */
export * from './composables/index';
export * from './components/index';
export { aiRoutes } from './router/index';

export {
  useAiUiHost,
  type AiGoalServicePort,
  type AiRepositoryServicePort,
  type AiTaskServicePort,
  type AiUiHost,
} from './ai-ui-host';
