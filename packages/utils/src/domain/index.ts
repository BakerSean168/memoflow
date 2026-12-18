export { Entity } from './entity';
export { AggregateRoot } from './aggregate-root';
export { ValueObject } from './value-object';
export { eventBus, GlobalEventBus } from './global-event-bus';
export { CrossPlatformEventBus } from '@memoflow/shared-primitives/cross-platform-event-bus';
export type { EventDeliveryMetadata } from '@memoflow/shared-primitives/cross-platform-event-bus';
export { createIdType } from './create-id-type';
export { flushDomainEvents, publishDomainEvents } from './flush-domain-events';
export {
  createTypedEventPort,
  createTypedEventPublisher,
  createTypedEventSubscriber,
} from '@memoflow/shared-primitives/typed-event-port';
export type {
  Publisher,
  Subscriber,
  TypedEventPort,
} from '@memoflow/shared-primitives/typed-event-port';

export { IdentityId } from './identity-id';
