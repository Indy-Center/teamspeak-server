/**
 * What larry and teamspeak-bot send each other, as JSON over larry's three teamspeak-bot routes.
 * A copy of indy-larry's `worker/src/teamspeak-shape.ts`: there is no shared package, so a change
 * there is made here too, field for field. New job and result types join these unions.
 */

/** A TeamSpeak job: one change teamspeak-bot applies over ServerQuery, or one report it makes. */
export type TsJob =
  | {
      jobId: string;
      /** Give `uid` the server groups in `add` and take those in `remove`; any other group is left alone. */
      type: 'set-groups';
      /** The client's unique identifier (TeamSpeak's `client_unique_identifier`). */
      uid: string;
      add: number[];
      remove: number[];
    }
  | {
      jobId: string;
      /**
       * Give `uid` exactly one position group, `sgid`, or none when it is null: take every other group in
       * `positionGroups` (all the position groups' sgids) from it. Works by database ID, so the client need
       * not be connected. `sgid` must be in `positionGroups`; neither may name an admin group.
       */
      type: 'set-position-group';
      uid: string;
      sgid: number | null;
      positionGroups: number[];
    }
  | {
      jobId: string;
      /**
       * Answer with one `accounts` result: every identity in the client database holding at least one of
       * `groups` (the groups the mapping names), with all its server groups, and the UIDs connected now.
       */
      type: 'report-accounts';
      groups: number[];
    }
  | {
      jobId: string;
      /**
       * Send `text` as a private text message to every client holding `uid` when the job is applied. By UID,
       * not client ID: TeamSpeak hands a freed client ID to the next client that joins.
       */
      type: 'send-text';
      /** The identity's unique identifier (TeamSpeak's `client_unique_identifier`), from its `client-connected` result. */
      uid: string;
      text: string;
    }
  | {
      jobId: string;
      /**
       * Make the position groups match `tags`, in order: one server group per tag, named by it, then answer
       * with one `position-groups` result. `known` is every sgid larry believes is a position group (empty on
       * the first run); a group not in it is never renamed, changed or deleted, unless it is an empty group
       * named by a tag holding nothing but position-group permissions, which an earlier try of the job made.
       */
      type: 'sync-position-groups';
      tags: string[];
      known: number[];
    };

/**
 * What teamspeak-bot reports, posted to `POST /teamspeak/results`.
 * `applied` and `failed` answer one job (a UID TeamSpeak doesn't know fails with `error: "unknown uid"`);
 * `heartbeat` comes every 5 minutes, `reconnected` after a lost ServerQuery connection is back.
 * `at` is when the bot sent it, as an ISO 8601 time. `accounts` answers `report-accounts`: `holders` are the
 * identities holding a group the job named, each with all its server groups; `connected` the UIDs connected
 * now, query clients excluded. `client-connected` is sent for each client that enters the server (query
 * clients excluded): its UID, its client ID for this connection (`clid`) and its nickname.
 * `position-groups` answers `sync-position-groups`: every tag of the job with its group's sgid, in the job's order.
 */
export type TsResult =
  | { type: 'applied'; jobId: string }
  | { type: 'failed'; jobId: string; error?: string }
  | { type: 'heartbeat'; at: string }
  | { type: 'reconnected'; at: string }
  | { type: 'accounts'; holders: { uid: string; groups: number[] }[]; connected: string[] }
  | { type: 'client-connected'; uid: string; clientId: number; nickname: string }
  | { type: 'position-groups'; jobId: string; groups: { tag: string; sgid: number }[] };
