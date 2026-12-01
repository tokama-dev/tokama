// What git says when it cannot name the author of a commit, and how Tokama words it for a person.

/** The two commands that give git a name and an email, in one sentence. */
export const IDENTITY_FIX = 'git config --global user.name "Your Name" and git config --global user.email "you@example.com"';

/** The plain reason a commit cannot be made. */
export const IDENTITY_UNKNOWN = "git doesn't know who you are";

/**
 * Whether git's text for a failed commit (or `var GIT_AUTHOR_IDENT`) says it has no author: with
 * the config empty it either names "identity unknown" or fails to guess an address from the host
 * name ("unable to auto-detect email address", "empty ident name").
 */
export const isIdentityMessage = (message: string): boolean => /identity unknown|unable to auto-detect|empty ident name|user\.name|user\.email/i.test(message);
