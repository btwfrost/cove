import { closeModal } from '../../lib/store';
import { Modal } from '../ui';
import { AddFriendsSection } from './groupDm/addFriendsSection';
import { CreateGroupView } from './groupDm/createGroupView';
import { GroupNameSection } from './groupDm/groupNameSection';
import { InviteLinkSection } from './groupDm/inviteLinkSection';
import { MembersSection } from './groupDm/membersSection';
import { NotifySection } from './groupDm/notifySection';
import { GroupSafetyCard } from './groupDm/safetyCard';
import { useGroupDm } from './groupDm/useGroupDm';

/**
 * Creates a group message, or edits one: name, friends to add, people to
 * remove. Opening it on a one to one thread lets that thread grow into a group.
 */
export function GroupDmModal({ dmId }: { dmId?: string }) {
  const {
    me,
    dm,
    friends,
    presence,
    isGroup,
    name,
    setName,
    picked,
    busy,
    notify,
    link,
    members,
    full,
    addable,
    toggle,
    create,
    rename,
    addPerson,
    updateNotify,
    makeLink,
    revokeLink,
    copyLink,
    removePerson,
  } = useGroupDm(dmId);

  if (dmId && !dm) return null;

  if (!dmId) {
    return (
      <CreateGroupView
        name={name}
        onNameChange={setName}
        friends={friends}
        me={me}
        picked={picked}
        busy={busy}
        onToggle={toggle}
        onCreate={() => void create()}
        onClose={closeModal}
      />
    );
  }

  return (
    <Modal
      title={isGroup ? 'Group settings' : 'Add people'}
      subtitle={
        isGroup
          ? 'Change the name, invite friends, set notices, or remove people from this group.'
          : 'Add a friend to turn this conversation into a group.'
      }
      onClose={closeModal}
    >
      <div className="space-y-4">
        {isGroup ? (
          <GroupNameSection
            name={name}
            currentName={dm?.name ?? ''}
            busy={busy}
            onNameChange={setName}
            onRename={() => void rename()}
          />
        ) : null}

        {isGroup ? (
          <NotifySection notify={notify} onUpdate={(next) => void updateNotify(next)} />
        ) : null}

        {isGroup ? (
          <InviteLinkSection
            link={link}
            busy={busy}
            onCopy={() => void copyLink()}
            onMake={() => void makeLink()}
            onRevoke={() => void revokeLink()}
          />
        ) : null}

        <MembersSection
          members={members}
          me={me}
          presence={presence}
          isGroup={isGroup}
          busy={busy}
          onRemovePerson={(person) => void removePerson(person)}
        />

        {isGroup ? <GroupSafetyCard dmId={dmId} /> : null}

        <AddFriendsSection
          isGroup={isGroup}
          full={full}
          addable={addable}
          presence={presence}
          me={me}
          busy={busy}
          onAddPerson={(person) => void addPerson(person)}
        />
      </div>
    </Modal>
  );
}
