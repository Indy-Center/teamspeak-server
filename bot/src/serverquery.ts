/**
 * The bot's view of one logged-in ServerQuery connection, on virtual server 1. ts3.ts implements it
 * with ts3-nodejs-library; the tests use a fake. Each call is one ServerQuery command, and a refused
 * command throws a QueryError carrying TeamSpeak's error id.
 */
export interface QuerySession {
  /** `clientgetdbidfromuid`: the client database ID of a UID. */
  databaseId(uid: string): Promise<string>;
  /** `servergroupaddclient`. */
  addServerGroup(databaseId: string, group: number): Promise<void>;
  /** `servergroupdelclient`. */
  removeServerGroup(databaseId: string, group: number): Promise<void>;
  /** `servergroupclientlist -names`: the clients holding a server group (none for an empty group). */
  groupMembers(group: number): Promise<{ uid: string; databaseId: string }[]>;
  /** `servergroupsbyclientid`: the IDs of every server group a client holds. */
  groupsOfClient(databaseId: string): Promise<number[]>;
  /** `clientlist -uid`: the UIDs connected now, query clients excluded. */
  connectedUids(): Promise<string[]>;
  /** `clientgetids`: the IDs (`clid`) of the clients connected now holding a UID; none if it isn't connected. */
  clientIds(uid: string): Promise<number[]>;
  /** `sendtextmessage` in client mode: a private message to the client with this ID (`clid`). */
  sendText(clientId: number, text: string): Promise<void>;
  /** `servergrouplist`: every server group, with its name and sort id. */
  serverGroups(): Promise<ServerGroup[]>;
  /** `servergroupadd`: a new regular server group named `name`; resolves its sgid. */
  createServerGroup(name: string): Promise<number>;
  /** `servergrouprename`. */
  renameServerGroup(group: number, name: string): Promise<void>;
  /** `servergroupdel force=1`: deletes the group even while clients hold it. */
  deleteServerGroup(group: number): Promise<void>;
  /** `servergrouppermlist -permsid`: the permissions a group holds, by name (none for a group with none). */
  groupPermissions(group: number): Promise<Record<string, number>>;
  /** `servergroupaddperm`, in one command: sets each named permission's value on the group. */
  setGroupPermissions(group: number, permissions: Record<string, number>): Promise<void>;
  /**
   * Calls `listener` for each client entering the server (`notifycliententerview`), query clients
   * excluded. The subscription belongs to the connection, so a new connection is subscribed again.
   */
  onClientEnter(listener: (client: { uid: string; clientId: number; nickname: string }) => void): void;
  /** Called once when the connection is lost, or closed by `quit`. */
  onClose(listener: () => void): void;
  /** Logs out and closes the connection. */
  quit(): Promise<void>;
}

/** A server group as `servergrouplist` shows it. */
export type ServerGroup = { sgid: number; name: string; sortId: number };

/** Opens a connection, logs in and selects virtual server 1. Rejects if any step fails. */
export type ConnectQuery = () => Promise<QuerySession>;

/** A command TeamSpeak refused, with its error id (`error id=... msg=...`). */
export class QueryError extends Error {
  constructor(
    readonly id: string,
    message: string,
    /** The permission TeamSpeak checked and refused, for error 2568. */
    readonly failedPermid?: number,
    /** What the bot was doing, such as `removing group 18`. */
    readonly during?: string,
  ) {
    super(message);
    this.name = 'QueryError';
  }
}

/** TeamSpeak's error ids the bot acts on. */
export const QUERY_ERRORS = {
  /** `database empty result set`: `clientgetdbidfromuid` for a UID the server has never seen. */
  emptyResult: '1281',
  /** `duplicate entry`: `servergroupaddclient` for a client already in the group. */
  duplicateEntry: '2561',
  /** `empty result set` (permissions): `servergroupdelclient` for a client not in the group. */
  notInGroup: '2563',
  /** `invalid clientID`: `sendtextmessage` to a client ID no client holds. */
  invalidClientId: '512',
} as const;

export function isQueryError(error: unknown, id: string): boolean {
  return error instanceof QueryError && error.id === id;
}
