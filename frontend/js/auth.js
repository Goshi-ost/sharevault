// Sender accounts with Amazon Cognito, called directly over HTTPS (no SDK, no build step).
// Tokens live in sessionStorage, so closing the tab signs the sender out.
import { config } from './settings.js';

const ENDPOINT = `https://cognito-idp.${config.region}.amazonaws.com/`;
const STORAGE_KEY = 'sharevault.session';

const FRIENDLY = {
  NotAuthorizedException: 'Incorrect email or password.',
  UserNotFoundException: 'Incorrect email or password.',
  UsernameExistsException: 'An account with this email already exists. Try signing in.',
  CodeMismatchException: 'That code is not right. Check the email and try again.',
  ExpiredCodeException: 'That code has expired. Request a new one.',
  LimitExceededException: 'Too many attempts. Wait a few minutes and try again.',
  TooManyRequestsException: 'Too many attempts. Wait a few minutes and try again.',
};

async function cognito(action, body) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': `AWSCognitoIdentityProviderService.${action}`,
    },
    body: JSON.stringify({ ClientId: config.userPoolClientId, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = String(data.__type || '').split('#').pop();
    const err = new Error(FRIENDLY[code] || data.message || 'Request failed. Please try again.');
    err.code = code;
    throw err;
  }
  return data;
}

function decodeJwt(token) {
  const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(decodeURIComponent(escape(atob(part))));
}

function saveSession(result, previousRefresh) {
  const claims = decodeJwt(result.IdToken);
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
    idToken: result.IdToken,
    refreshToken: result.RefreshToken || previousRefresh,
    expiresAt: claims.exp,
    email: claims.email,
  }));
}

function loadSession() {
  try { return JSON.parse(sessionStorage.getItem(STORAGE_KEY)); } catch { return null; }
}

export const signUp = (email, password) => cognito('SignUp', {
  Username: email,
  Password: password,
  UserAttributes: [{ Name: 'email', Value: email }],
});

export const confirmSignUp = (email, code) => cognito('ConfirmSignUp', { Username: email, ConfirmationCode: code });
export const resendCode = (email) => cognito('ResendConfirmationCode', { Username: email });
export const forgotPassword = (email) => cognito('ForgotPassword', { Username: email });
export const confirmForgotPassword = (email, code, password) => cognito('ConfirmForgotPassword', {
  Username: email, ConfirmationCode: code, Password: password,
});

export async function signIn(email, password) {
  const res = await cognito('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    AuthParameters: { USERNAME: email, PASSWORD: password },
  });
  if (!res.AuthenticationResult) throw new Error('This account needs a sign-in step ShareVault does not support yet.');
  saveSession(res.AuthenticationResult);
}

/** A valid ID token, refreshed if it is about to expire, or null if signed out. */
export async function getIdToken() {
  const session = loadSession();
  if (!session) return null;
  if (session.expiresAt - 60 > Date.now() / 1000) return session.idToken;
  try {
    const res = await cognito('InitiateAuth', {
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { REFRESH_TOKEN: session.refreshToken },
    });
    saveSession(res.AuthenticationResult, session.refreshToken);
    return res.AuthenticationResult.IdToken;
  } catch {
    sessionStorage.removeItem(STORAGE_KEY);
    return null;
  }
}

export function currentEmail() {
  return loadSession()?.email ?? null;
}

export async function signOut() {
  const session = loadSession();
  sessionStorage.removeItem(STORAGE_KEY);
  if (session?.refreshToken) {
    await cognito('RevokeToken', { Token: session.refreshToken }).catch(() => {});
  }
}
