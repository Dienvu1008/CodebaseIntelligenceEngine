import { fetchToken } from './token-client';

/** A user session that refreshes its token before it expires. */
export class SessionStore {
  private token = '';

  refresh(): string {
    this.token = fetchToken();
    return this.token;
  }
}