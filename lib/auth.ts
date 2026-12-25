import { betterAuth } from "better-auth";
import { database } from "@/lib/database";

export const auth = betterAuth({
  database,
  // Keep write-capable and refresh credentials available only to server callers.
  disabledPaths: ["/get-access-token", "/refresh-token"],
  baseURL: process.env.BETTER_AUTH_URL!,
  secret: process.env.BETTER_AUTH_SECRET!,
  socialProviders: {
    google: {
      clientId: process.env.AUTH_GOOGLE_ID!,
      clientSecret: process.env.AUTH_GOOGLE_SECRET!,
      disableDefaultScope: true,
      scope: ["openid", "email", "profile"],
      accessType: "online",
    },
  },
  plugins: [{
    id: "google-identity-only",
    init(context) {
      const google = context.socialProviders.find((provider) => provider.id === "google");
      if (!google) return;
      const createAuthorizationURL = google.createAuthorizationURL.bind(google);
      google.createAuthorizationURL = async (options) => {
        const url = await createAuthorizationURL(options);
        // Better Auth 1.6 enables incremental consent by default. Keep prior Drive grants out of sign-in.
        url.searchParams.set("include_granted_scopes", "false");
        return url;
      };
    },
  }],
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    cookieCache: {
      enabled: true,
      maxAge: 60 * 60,
      strategy: "jwe",
      version: "2",
    },
  },
});

export type Session = typeof auth.$Infer.Session;
