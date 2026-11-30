import dotenv from "dotenv";
import express from "express";
import type { Request, Response } from "express";
import * as trpcExpress from "@trpc/server/adapters/express";
import { appRouter } from "./routers/_app.js";
import { createContext } from "./context.js";
import prismaModule from "./prisma.js";
import cors from "cors";
import type { CorsOptions as CorsOptionsType } from "cors";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import crypto from "crypto";
import { clientIp } from "./utils/client-ip.js";
import {
  CheckoutVerificationError,
  paymentService,
} from "./services/payment.service.js";
import { userService } from "./services/user.service.js";
import { verifyToken } from "./utils/auth.js";
import { SUBSCRIPTION_STATUS } from "./constants/subscription.js";
import { lockUserMembership } from "./lib/user-membership-lock.js";
import { discordService } from "./services/discord.service.js";
import {
  createDiscordOAuthState,
  verifyDiscordOAuthState,
} from "./utils/discord-oauth-state.js";
import { subscribeInputSchema } from "./routers/newsletter.js";
import {
  newsletterService,
  newsletterConfirmRedirectUrl,
  newsletterUnsubscribedRedirectUrl,
} from "./services/newsletter.service.js";

dotenv.config();

const CRON_SECRET = process.env.CRON_SECRET;
if (!CRON_SECRET) {
  throw new Error("CRON_SECRET is not defined in the environment variables");
}

const app = express();

// added trust proxy
const rawTrustProxy = process.env.TRUST_PROXY;
let TRUST_PROXY: boolean | number | string;

if (!rawTrustProxy) {
 TRUST_PROXY = 1; 
} else if (rawTrustProxy === "false") {
  TRUST_PROXY = false; 
} else if (rawTrustProxy === "true") {
  TRUST_PROXY = true; 
} else if (!isNaN(Number(rawTrustProxy))) {
  TRUST_PROXY = Number(rawTrustProxy); 
} else {
  TRUST_PROXY = rawTrustProxy; 
}

app.set("trust proxy", TRUST_PROXY);

const PORT = process.env.PORT || 4000;
const CORS_ORIGINS = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean)
  : ["http://localhost:3000", "http://localhost:5000"];

// one hop: railway. the visitor address comes from cf-connecting-ip, not this.
app.set("trust proxy", 1);

// same-origin corp would hide api responses from www.opensox.ai
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  })
);

// before rate limits, so a 429 still carries access-control-allow-origin
const corsOptions: CorsOptionsType = {
  origin: (origin, callback) => {
    if (!origin || CORS_ORIGINS.includes(origin)) {
      callback(null, origin);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
  maxAge: 86400, // 24 hours
};

app.use(cors(corsOptions));

// Different rate limits for different endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many login attempts, please try again later",
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIp(req),
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: "Too many requests from this IP",
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIp(req),
  handler: (req, res) => {
    console.log(`[RATE LIMIT] IP ${clientIp(req)} hit API rate limit`);
    res.status(429).json({ error: "Too many requests from this IP" });
  }
});

const newsletterSubscribeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many subscribe attempts, please try again later",
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIp(req),
  handler: (req, res) => {
    console.log(`[RATE LIMIT] IP ${clientIp(req)} hit newsletter subscribe rate limit`);
    res.status(429).json({ error: "Too many subscribe attempts, please try again later" });
  },
});

// Request size limits (except for webhook - needs raw body)
app.use("/webhook/razorpay", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "10kb" }));
app.use(express.urlencoded({ limit: "10kb", extended: true }));

// Test endpoint
app.get("/test", apiLimiter, (req: Request, res: Response) => {
  res.status(200).json({ status: "ok", message: "Test endpoint is working" });
});

// Discord Community Invite Endpoint (Protected)
app.get("/join-community", apiLimiter, async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Unauthorized - Authorization header with Bearer token required",
      });
    }

    const token = authHeader.substring(7);

    // Verify token and get user
    let user;
    try {
      user = await verifyToken(token);
    } catch (error) {
      return res.status(401).json({ error: "Unauthorized - Invalid token" });
    }

    const { isPaidUser } = await userService.checkSubscriptionStatus(
      prismaModule.prisma,
      user.id
    );

    if (!isPaidUser) {
      return res.status(403).json({
        error: "Forbidden - Active subscription required to join community",
      });
    }

    if (!discordService.isAutomationEnabled()) {
      return res.status(400).json({
        error: "Discord automation is not enabled",
      });
    }

    const discordAccount = await discordService.getDiscordAccountForUser(user.id);
    if (!discordAccount || !discordAccount.providerAccountId) {
      return res.status(409).json({
        error: "Discord account not connected",
        mode: "automated",
        needsDiscordConnection: true,
      });
    }

    if (!discordAccount.access_token) {
      return res.status(409).json({
        error: "Discord access token missing, please reconnect Discord",
        mode: "automated",
        needsDiscordConnection: true,
      });
    }

    await discordService.addMemberToProGuild(
      discordAccount.providerAccountId,
      discordAccount.access_token
    );

    return res.status(200).json({
      mode: "automated",
      joined: true,
      message: "Connected successfully. You have been added to the pro community.",
    });
  } catch (error: any) {
    console.error("Community invite error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

app.get("/discord/connect-url", apiLimiter, async (req: Request, res: Response) => {
  try {
    if (!discordService.isAutomationEnabled()) {
      return res.status(400).json({
        error: "Discord automation is not enabled",
      });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Unauthorized - Authorization header with Bearer token required",
      });
    }

    const token = authHeader.substring(7);
    let user;
    try {
      user = await verifyToken(token);
    } catch {
      return res.status(401).json({ error: "Unauthorized - Invalid token" });
    }

    const { isPaidUser } = await userService.checkSubscriptionStatus(
      prismaModule.prisma,
      user.id
    );
    if (!isPaidUser) {
      return res.status(403).json({
        error: "Forbidden - Active subscription required to join community",
      });
    }

    const state = createDiscordOAuthState(user.id);
    const authUrl = discordService.buildAuthorizationUrl(state);

    return res.status(200).json({ authUrl });
  } catch (error) {
    console.error("Discord connect-url error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

app.get(
  "/discord/community-status",
  apiLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!discordService.isAutomationEnabled()) {
        return res.status(200).json({
          mode: "disabled",
          connected: false,
          joined: false,
        });
      }

      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({
          error: "Unauthorized - Authorization header with Bearer token required",
        });
      }

      const token = authHeader.substring(7);
      let user;
      try {
        user = await verifyToken(token);
      } catch {
        return res.status(401).json({ error: "Unauthorized - Invalid token" });
      }

      const discordAccount = await discordService.getDiscordAccountForUser(user.id);
      if (!discordAccount?.providerAccountId) {
        return res.status(200).json({
          mode: "automated",
          connected: false,
          joined: false,
        });
      }

      const joined = await discordService.isMemberOfProGuild(
        discordAccount.providerAccountId
      );

      return res.status(200).json({
        mode: "automated",
        connected: true,
        joined,
      });
    } catch (error) {
      console.error("Discord community-status error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }
);

app.get("/auth/discord/callback", apiLimiter, async (req: Request, res: Response) => {
  const successUrl =
    process.env.DISCORD_CONNECT_SUCCESS_URL ||
    `${CORS_ORIGINS[0]}/dashboard/account?discord=joined`;
  const failureBaseUrl =
    process.env.DISCORD_CONNECT_FAILURE_URL || `${CORS_ORIGINS[0]}/dashboard/account`;

  try {
    if (!discordService.isAutomationEnabled()) {
      return res.redirect(`${failureBaseUrl}?discord=feature_disabled`);
    }

    const code = req.query.code;
    const state = req.query.state;
    if (typeof code !== "string" || typeof state !== "string") {
      return res.redirect(`${failureBaseUrl}?discord=invalid_callback`);
    }

    const statePayload = verifyDiscordOAuthState(state);
    if (!statePayload) {
      return res.redirect(`${failureBaseUrl}?discord=invalid_state`);
    }

    const { isPaidUser } = await userService.checkSubscriptionStatus(
      prismaModule.prisma,
      statePayload.userId
    );
    if (!isPaidUser) {
      return res.redirect(`${failureBaseUrl}?discord=subscription_required`);
    }

    const tokenResponse = await discordService.exchangeCodeForToken(code);
    const discordUser = await discordService.fetchCurrentDiscordUser(
      tokenResponse.access_token
    );

    const discordAccountPayload: {
      userId: string;
      discordUserId: string;
      accessToken: string;
      expiresIn: number;
      tokenType: string;
      refreshToken?: string;
      scope?: string;
    } = {
      userId: statePayload.userId,
      discordUserId: discordUser.id,
      accessToken: tokenResponse.access_token,
      expiresIn: tokenResponse.expires_in,
      tokenType: tokenResponse.token_type,
    };
    if (tokenResponse.refresh_token !== undefined) {
      discordAccountPayload.refreshToken = tokenResponse.refresh_token;
    }
    if (tokenResponse.scope !== undefined) {
      discordAccountPayload.scope = tokenResponse.scope;
    }

    await discordService.upsertDiscordAccount(discordAccountPayload);
    await discordService.addMemberToProGuild(
      discordUser.id,
      tokenResponse.access_token
    );

    return res.redirect(successUrl);
  } catch (error) {
    console.error("Discord callback error:", error);
    return res.redirect(`${failureBaseUrl}?discord=callback_failed`);
  }
});

app.post(
  "/internal/jobs/expire-subscriptions",
  apiLimiter,
  async (req: Request, res: Response) => {
    try {
      const requestSecret = req.headers["x-cron-secret"];
      if (requestSecret !== CRON_SECRET) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const cutoff = new Date();
      const expiredSubscriptions = await prismaModule.prisma.subscription.findMany({
        where: {
          status: SUBSCRIPTION_STATUS.ACTIVE,
          endDate: { lt: cutoff },
        },
        include: {
          user: true,
        },
        take: 500,
      });

      if (expiredSubscriptions.length === 0) {
        return res.status(200).json({
          status: "ok",
          expiredCount: 0,
          removedFromDiscordCount: 0,
          skipped: !discordService.isAutomationEnabled(),
        });
      }

      let removedFromDiscordCount = 0;
      let failedDiscordRemovals = 0;
      let expiredCount = 0;

      // a renewal can move the end date after this job read the row
      const expireIfStillDue = async (subscriptionId: string) => {
        const updated = await prismaModule.prisma.subscription.updateMany({
          where: {
            id: subscriptionId,
            status: SUBSCRIPTION_STATUS.ACTIVE,
            endDate: { lt: cutoff },
          },
          data: { status: SUBSCRIPTION_STATUS.EXPIRED },
        });
        return updated.count === 1;
      };

      const hasLiveMembership = async (
        userId: string,
        db: Pick<typeof prismaModule.prisma, "subscription"> = prismaModule.prisma,
      ) => {
        const live = await db.subscription.findFirst({
          where: {
            userId,
            status: SUBSCRIPTION_STATUS.ACTIVE,
            endDate: { gte: new Date() },
          },
          select: { id: true },
        });
        return Boolean(live);
      };

      // a removal that finishes after the lock is gone must not leave a paid member out
      const restoreDiscordIfLive = async (userId: string) => {
        if (!(await hasLiveMembership(userId))) return;
        const discordAccount =
          await discordService.getDiscordCredentialsForGuildJoin(userId);
        if (!discordAccount) return;
        await discordService.addMemberToProGuild(
          discordAccount.discordUserId,
          discordAccount.accessToken,
        );
      };

      const automationEnabled = discordService.isAutomationEnabled();
      const discordCandidates = expiredSubscriptions.filter((subscription) => {
        const discordUserId = (subscription.user as { discordUserId?: string | null })
          .discordUserId;
        return automationEnabled && Boolean(discordUserId);
      });

      for (const subscription of expiredSubscriptions) {
        if (discordCandidates.includes(subscription)) continue;
        if (await expireIfStillDue(subscription.id)) expiredCount += 1;
      }

      const usersWithLiveSub = new Set<string>();
      if (discordCandidates.length > 0) {
        const liveRows = await prismaModule.prisma.subscription.findMany({
          where: {
            userId: { in: [...new Set(discordCandidates.map((row) => row.userId))] },
            status: SUBSCRIPTION_STATUS.ACTIVE,
            endDate: { gte: cutoff },
          },
          select: { userId: true },
        });
        for (const row of liveRows) usersWithLiveSub.add(row.userId);
      }

      for (const subscription of discordCandidates) {
        const discordUserId = (subscription.user as { discordUserId?: string | null })
          .discordUserId;
        if (!discordUserId) continue;

        if (usersWithLiveSub.has(subscription.userId)) {
          if (await expireIfStillDue(subscription.id)) expiredCount += 1;
          continue;
        }

        // the discord call stays outside the membership lock. a transaction timeout
        // releases that lock while the HTTP request can still complete and remove
        // someone who renewed. recovery runs only after that request settles.
        let removal: Promise<void> | null = null;
        let restoredAfterRemoval = false;
        try {
          const shouldRemove = await prismaModule.prisma.$transaction(async (tx) => {
            await lockUserMembership(tx, subscription.userId);
            return !(await hasLiveMembership(subscription.userId, tx));
          });

          if (!shouldRemove) {
            if (await expireIfStillDue(subscription.id)) expiredCount += 1;
            continue;
          }

          removal = discordService.removeMemberFromProGuild(discordUserId);
          try {
            await removal;
            removedFromDiscordCount += 1;
          } finally {
            await restoreDiscordIfLive(subscription.userId);
            restoredAfterRemoval = true;
          }

          if (
            !(await hasLiveMembership(subscription.userId)) &&
            (await expireIfStillDue(subscription.id))
          ) {
            expiredCount += 1;
          }
        } catch (error) {
          if (removal && !restoredAfterRemoval) {
            await removal.catch(() => undefined);
            try {
              await restoreDiscordIfLive(subscription.userId);
            } catch (restoreError) {
              console.error(
                `Failed to restore Discord user ${discordUserId} after removal:`,
                restoreError,
              );
            }
          }
          failedDiscordRemovals += 1;
          console.error(
            `Failed to remove Discord user ${discordUserId} for subscription ${subscription.id}:`,
            error
          );
        }
      }

      return res.status(200).json({
        status: "ok",
        expiredCount,
        removedFromDiscordCount,
        failedDiscordRemovals,
      });
    } catch (error) {
      console.error("Expire subscriptions job failed:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }
);

// Razorpay Webhook Handler (Backup Flow)
app.post("/webhook/razorpay", async (req: Request, res: Response) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error("RAZORPAY_WEBHOOK_SECRET not configured");
      return res.status(500).json({ error: "Webhook not configured" });
    }

    // Get signature from headers
    const signature = req.headers["x-razorpay-signature"] as string;
    if (!signature) {
      return res.status(400).json({ error: "Missing signature" });
    }

    // Verify webhook signature
    const body = req.body.toString();
    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(body)
      .digest("hex");

    const isValidSignature = crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSignature)
    );

    if (!isValidSignature) {
      console.error("Invalid webhook signature");
      return res.status(400).json({ error: "Invalid signature" });
    }

    // Parse the event
    const event = JSON.parse(body);
    const eventType = event.event;

    // Handle payment.captured event
    if (eventType === "payment.captured") {
      const payment = event.payload.payment.entity;

      // Extract payment details
      const razorpayPaymentId = payment.id;
      const razorpayOrderId = payment.order_id;

      // Get user ID from order notes (should be stored when creating order)
      const notes = payment.notes || {};
      const userId = notes.user_id;

      if (!userId) {
        console.error("User ID not found in payment notes");
        return res.status(400).json({ error: "User ID not found" });
      }

      // Get plan ID from notes
      const planId = notes.plan_id;
      if (!planId) {
        console.error("Plan ID not found in payment notes");
        return res.status(400).json({ error: "Plan ID not found" });
      }

      try {
        const captured = await paymentService.assertPaymentMatchesOrder({
          userId,
          planId,
          orderId: razorpayOrderId,
          paymentId: razorpayPaymentId,
        });

        await paymentService.fulfillPayment({
          userId,
          planId,
          paymentData: {
            razorpayPaymentId,
            razorpayOrderId,
            amount: captured.amount,
            currency: captured.currency,
          },
          sendConfirmationEmail: true,
        });

        console.log(
          `✅ Webhook: Payment ${razorpayPaymentId} processed successfully`
        );
        return res.status(200).json({ status: "ok" });
      } catch (error: any) {
        if (error instanceof CheckoutVerificationError) {
          console.error(
            `Webhook rejected payment ${razorpayPaymentId}:`,
            error.message
          );
          return res
            .status(200)
            .json({ status: "ok", note: "payment rejected" });
        }

        console.error("Webhook payment processing error:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }

    // Acknowledge other events
    return res.status(200).json({ status: "ok" });
  } catch (error: any) {
    console.error("Webhook error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Connect to database
prismaModule.connectDB();

app.post(
  "/newsletter/subscribe",
  newsletterSubscribeLimiter,
  async (req: Request, res: Response) => {
    const parsed = subscribeInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: "Invalid input" });
    }

    try {
      const result = await newsletterService.subscribe(
        prismaModule.prisma,
        parsed.data
      );
      return res.status(200).json(result);
    } catch (error) {
      if (process.env.NODE_ENV !== "production") {
        console.error("Newsletter subscribe error:", error);
      }
      return res.status(500).json({ ok: false, error: "Something went wrong" });
    }
  }
);

app.get(
  "/newsletter/confirm",
  apiLimiter,
  async (req: Request, res: Response) => {
    const token = req.query.token;
    if (typeof token !== "string" || token.length === 0) {
      return res.redirect(newsletterConfirmRedirectUrl("expired"));
    }

    try {
      const result = await newsletterService.confirm(
        prismaModule.prisma,
        token
      );
      return res.redirect(newsletterConfirmRedirectUrl(result.status));
    } catch (error) {
      if (process.env.NODE_ENV !== "production") {
        console.error("Newsletter confirm error:", error);
      }
      return res.redirect(newsletterConfirmRedirectUrl("expired"));
    }
  }
);

app.get(
  "/newsletter/unsubscribe",
  apiLimiter,
  async (req: Request, res: Response) => {
    const token = req.query.token;
    if (typeof token === "string" && token.length > 0) {
      try {
        await newsletterService.unsubscribe(prismaModule.prisma, token);
      } catch (error) {
        if (process.env.NODE_ENV !== "production") {
          console.error("Newsletter unsubscribe error:", error);
        }
      }
    }

    return res.redirect(newsletterUnsubscribedRedirectUrl());
  }
);

// Apply rate limiting to tRPC endpoints
app.use("/trpc/newsletter.subscribe", newsletterSubscribeLimiter);
app.use("/trpc", apiLimiter);

// tRPC middleware
app.use(
  "/trpc",
  trpcExpress.createExpressMiddleware({
    router: appRouter,
    createContext,
  })
);

// Global error handling
app.use((err: Error, req: Request, res: Response, next: Function) => {
  console.error(err.stack);
  res.status(500).json({
    error: "Internal Server Error",
    message: process.env.NODE_ENV === "development" ? err.message : undefined,
  });
});

app.listen(PORT, () => {
  console.log(`tRPC server running on http://localhost:${PORT}`);
});
