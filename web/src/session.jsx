import { createContext, useContext } from 'react';

/**
 * Who is signed in, as /api/me last answered (null when signed out), plus the
 * two ways the app changes that: `signedOut` when a request comes back 401,
 * and `signOut` when the member presses the button.
 */
export const SessionContext = createContext({ me: null, signedOut: () => {}, signOut: async () => {} });

export const useSession = () => useContext(SessionContext);

/** Approved admins only — a deactivated admin keeps isAdmin but loses the powers. */
export const isActiveAdmin = (me) => me?.isAdmin === true && me?.status === 'APPROVED';
