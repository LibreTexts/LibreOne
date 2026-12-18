import { EventSubscriberController } from "@server/controllers/EventSubscriberController";
import { Organization, OrganizationSystem, User } from "@server/models";
import TypedEventEmitter from "./TypedEventEmitter";
import type { EventSubscriberEvents } from "@server/types/eventsubscribers";

export const EventSubscriberEmitter =
  new TypedEventEmitter<EventSubscriberEvents>();

const controller = new EventSubscriberController();

/**
 * Reloads a user with their organizations, in the same shape as GET /users/:uuid.
 * Falls back to the original payload if the user no longer exists.
 */
export async function withUserOrganizations(user: { uuid: string }) {
  const found = await User.findByPk(user.uuid, {
    include: [{
      model: Organization,
      attributes: ['id', 'name', 'logo'],
      through: { attributes: ['admin_role'], as: 'user_organization' },
      include: [
        { model: OrganizationSystem, attributes: ['id', 'name', 'logo'] },
      ],
    }],
  });
  return found?.get({ plain: true }) ?? user;
}

EventSubscriberEmitter.onAny(async (event, payload) => {
  const subscribers = await controller.getEventSubscribers(event);
  if (!subscribers?.length) return;

  try {
    const body = event === 'user:created' || event === 'user:updated'
      ? await withUserOrganizations(payload as EventSubscriberEvents['user:created'])
      : payload;
    await controller.signAndSend(subscribers, event, body);
  } catch (e) {
    console.error(
      `[EventSubscriberEmitter] Error sending event ${event} to subscribers`,
      e
    );
  }
});
