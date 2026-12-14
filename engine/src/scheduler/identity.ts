import type { GitLabReader } from '../gitlab/client.js';
import { currentUser } from '../gitlab/queries.js';
import type { GitLabUser } from '../gitlab/types.js';
import type { Logger } from '../log.js';

export class MikeIdentity {
  private user: GitLabUser | null = null;
  private inflight: Promise<GitLabUser> | null = null;

  constructor(
    private readonly gitlab: GitLabReader,
    private readonly log: Logger,
  ) {}

  get(signal?: AbortSignal): Promise<GitLabUser> {
    if (this.user !== null) return Promise.resolve(this.user);
    if (this.inflight !== null) return this.inflight;
    const request = currentUser(signal === undefined ? this.gitlab : withSignal(this.gitlab, signal)).then((user) => {
      this.user = user;
      this.log.info('gitlab identity loaded', { username: user.username });
      return user;
    });
    const settled = request.finally(() => {
      if (this.inflight === settled) this.inflight = null;
    });
    this.inflight = settled;
    return settled;
  }

  forget(): void {
    this.user = null;
  }
}

function withSignal(gitlab: GitLabReader, signal: AbortSignal): GitLabReader {
  return {
    get: (p, q, o) => gitlab.get(p, q, { ...o, signal }),
    getAll: (p, q, o) => gitlab.getAll(p, q, { ...o, signal }),
    getText: (p, q, o) => gitlab.getText(p, q, { ...o, signal }),
  };
}
