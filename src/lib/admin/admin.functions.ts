import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import type { User } from "@supabase/supabase-js";
import type { Json, TablesUpdate } from "@/integrations/supabase/types";
import type { AdminOrderSummary, AdminUserSummary } from "./types";

function metadataString(metadata: unknown, key: string): string | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

async function authorizeAdmin(mutation = false) {
  const request = getRequest();
  const { assertSameOrigin, requireAdmin } = await import("@/lib/admin-auth.server");
  if (mutation) assertSameOrigin(request);
  return requireAdmin(request);
}

async function writeAdminAudit(input: {
  adminId: string;
  adminEmail?: string;
  action: string;
  targetType: string;
  targetId: string | null;
  details?: Record<string, unknown>;
}) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { error } = await supabaseAdmin.from("admin_audit_logs").insert({
    admin_id: input.adminId,
    admin_email: input.adminEmail || "unknown@memorywedding.com",
    action: input.action,
    target_type: input.targetType,
    target_id: input.targetId,
    details: (input.details || {}) as Json,
  });
  if (error) console.error("Failed to write admin audit log", error);
}

export const getAdminOrdersServer = createServerFn({ method: "GET" })
  .validator((input: unknown) =>
    z
      .object({
        status: z
          .enum(["all", "real", "test", "success", "pending", "failed", "refunded"])
          .optional(),
      })
      .optional()
      .parse(input),
  )
  .handler(async ({ data: options }) => {
    await authorizeAdmin();
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

      // Query transactions with wildcard to avoid missing-column errors
      let query = supabaseAdmin
        .from("transactions")
        .select("*")
        .order("created_at", { ascending: false });

      if (
        options?.status &&
        options.status !== "all" &&
        options.status !== "real" &&
        options.status !== "test"
      ) {
        if (options.status === "success") {
          query = query.in("status", ["success", "paid"]);
        } else if (options.status === "refunded") {
          query = query.in("status", ["refunded", "cancelled"]);
        } else {
          query = query.eq("status", options.status);
        }
      }

      const { data: rows, error } = await query;
      if (error) {
        console.error("Failed to query transactions in getAdminOrdersServer", error);
        throw error;
      }

      // Collect user profiles and auth emails
      const userIds = Array.from(
        new Set((rows || []).map((r) => r.user_id).filter(Boolean)),
      ) as string[];
      const userMap: Record<string, { email?: string; full_name?: string }> = {};

      if (userIds.length > 0) {
        try {
          const { data: usersData } = await supabaseAdmin.auth.admin.listUsers({ perPage: 1000 });
          (usersData?.users || []).forEach((u) => {
            if (userIds.includes(u.id)) {
              userMap[u.id] = {
                email: u.email,
                full_name:
                  metadataString(u.user_metadata, "full_name") ||
                  metadataString(u.user_metadata, "name"),
              };
            }
          });
        } catch (err) {
          console.warn("Could not list auth users in getAdminOrdersServer", err);
        }

        try {
          const { data: profiles } = await supabaseAdmin
            .from("profiles")
            .select("id, full_name, avatar_url")
            .in("id", userIds);

          (profiles || []).forEach((p) => {
            if (userMap[p.id]) {
              userMap[p.id].full_name = p.full_name || userMap[p.id].full_name;
            } else {
              userMap[p.id] = { full_name: p.full_name ?? undefined };
            }
          });
        } catch (err) {
          console.warn("Could not query profiles in getAdminOrdersServer", err);
        }
      }

      // Collect invitation info
      const invitationIds = Array.from(
        new Set((rows || []).map((r) => r.invitation_id).filter(Boolean)),
      ) as string[];
      const invMap: Record<string, { slug: string; partners: string }> = {};

      if (invitationIds.length > 0) {
        try {
          const { data: invitations } = await supabaseAdmin
            .from("invitations")
            .select("id, slug, partner_one, partner_two")
            .in("id", invitationIds);

          (invitations || []).forEach((inv) => {
            invMap[inv.id] = {
              slug: inv.slug,
              partners: `${inv.partner_one || ""} & ${inv.partner_two || ""}`.trim(),
            };
          });
        } catch (err) {
          console.warn("Could not query invitations for orders", err);
        }
      }

      const list: AdminOrderSummary[] = (rows || []).map((r) => {
        const userProfile = userMap[r.user_id];
        const invInfo = r.invitation_id ? invMap[r.invitation_id] : undefined;
        const isTestOrder = r.is_test_order === true;

        return {
          id: r.id,
          merchantOid: r.merchant_oid || "",
          userId: r.user_id,
          userEmail: userProfile?.email || "kullanici@memorywedding.com",
          userName: userProfile?.full_name || "İsimsiz Kullanıcı",
          invitationId: r.invitation_id,
          invitationSlug: invInfo?.slug,
          partnerNames: invInfo?.partners,
          packageType: r.package_type || "standard",
          amount: Number(r.amount) || 0,
          currency: r.currency || "TL",
          status: (r.status as AdminOrderSummary["status"]) || "pending",
          isTestOrder,
          refundStatus: (r.refund_status as AdminOrderSummary["refundStatus"]) || "none",
          adminNotes: r.admin_notes || undefined,
          createdAt: r.created_at || new Date().toISOString(),
          updatedAt: r.updated_at || r.created_at || new Date().toISOString(),
          firstUtmSource: r.first_utm_source,
          firstUtmMedium: r.first_utm_medium,
          firstUtmCampaign: r.first_utm_campaign,
          firstUtmContent: r.first_utm_content,
          lastUtmSource: r.last_utm_source,
          lastUtmMedium: r.last_utm_medium,
          lastUtmCampaign: r.last_utm_campaign,
          lastUtmContent: r.last_utm_content,
          gclid: r.gclid,
          fbclid: r.fbclid,
          landingPage: r.landing_page,
          referrer: r.referrer,
        };
      });

      if (options?.status === "real") {
        return list.filter((o) => !o.isTestOrder);
      }
      if (options?.status === "test") {
        return list.filter((o) => o.isTestOrder);
      }

      return list;
    } catch (error) {
      console.error("Critical error in getAdminOrdersServer", error);
      return [];
    }
  });

export const deleteAdminOrderServer = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        orderId: z.string().uuid(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { user } = await authorizeAdmin(true);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: order, error: fetchError } = await supabaseAdmin
      .from("transactions")
      .select("id, merchant_oid, is_test_order")
      .eq("id", data.orderId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!order) throw new Error("Sipariş bulunamadı.");
    if (order.is_test_order !== true) {
      throw new Error("Gerçek sipariş kayıtları kalıcı olarak silinemez.");
    }

    const { error } = await supabaseAdmin
      .from("transactions")
      .delete()
      .eq("id", data.orderId)
      .eq("is_test_order", true);
    if (error) throw error;
    await writeAdminAudit({
      adminId: user.id,
      adminEmail: user.email,
      action: "delete_test_order",
      targetType: "transaction",
      targetId: data.orderId,
      details: { merchantOid: order.merchant_oid },
    });
    return { success: true };
  });

export const purgeTestOrdersServer = createServerFn({ method: "POST" }).handler(async () => {
  const { user } = await authorizeAdmin(true);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: rows, error: fetchError } = await supabaseAdmin
    .from("transactions")
    .select("id")
    .eq("is_test_order", true);

  if (fetchError) throw fetchError;

  const testIds = (rows || []).map((row) => row.id);

  if (testIds.length > 0) {
    const { error: delError } = await supabaseAdmin.from("transactions").delete().in("id", testIds);
    if (delError) throw delError;
  }

  await writeAdminAudit({
    adminId: user.id,
    adminEmail: user.email,
    action: "purge_test_orders",
    targetType: "transaction",
    targetId: null,
    details: { count: testIds.length },
  });
  return { success: true, count: testIds.length };
});

export const updateOrderAdminNotesServer = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        orderId: z.string().uuid(),
        notes: z.string().optional(),
        refundStatus: z
          .enum(["none", "requested", "under_review", "externally_refunded"])
          .optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { user } = await authorizeAdmin(true);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const payload: TablesUpdate<"transactions"> = {
      updated_at: new Date().toISOString(),
    };
    if (data.notes !== undefined) payload.admin_notes = data.notes;
    if (data.refundStatus !== undefined) payload.refund_status = data.refundStatus;

    const { data: result, error } = await supabaseAdmin
      .from("transactions")
      .update(payload)
      .eq("id", data.orderId)
      .select()
      .single();

    if (error) throw error;
    await writeAdminAudit({
      adminId: user.id,
      adminEmail: user.email,
      action: "update_order",
      targetType: "transaction",
      targetId: data.orderId,
      details: { notesChanged: data.notes !== undefined, refundStatus: data.refundStatus },
    });
    return result;
  });

export const getAdminUsersServer = createServerFn({ method: "GET" }).handler(
  async (): Promise<AdminUserSummary[]> => {
    await authorizeAdmin();
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

      // 1. Fetch auth users
      let authUsers: User[] = [];
      try {
        const { data: usersData } = await supabaseAdmin.auth.admin.listUsers({ perPage: 1000 });
        authUsers = usersData?.users || [];
      } catch (err) {
        console.warn("Could not list auth users in getAdminUsersServer", err);
      }

      // 2. Fetch profiles
      const { data: profiles } = await supabaseAdmin
        .from("profiles")
        .select("*")
        .order("created_at", { ascending: false });

      // 3. Fetch admin roles
      const { data: roles } = await supabaseAdmin
        .from("user_roles")
        .select("user_id, role")
        .eq("role", "admin");

      const adminSet = new Set((roles || []).map((r) => r.user_id));

      // 4. Fetch invitation counts
      const { data: invitations } = await supabaseAdmin.from("invitations").select("user_id, id");
      const eventCountMap: Record<string, number> = {};
      (invitations || []).forEach((inv) => {
        if (inv.user_id) eventCountMap[inv.user_id] = (eventCountMap[inv.user_id] || 0) + 1;
      });

      // 5. Fetch transactions counts and spent
      const { data: transactions } = await supabaseAdmin
        .from("transactions")
        .select("user_id, amount, status");
      const orderCountMap: Record<string, number> = {};
      const spentMap: Record<string, number> = {};

      (transactions || []).forEach((tx) => {
        if (tx.user_id) {
          orderCountMap[tx.user_id] = (orderCountMap[tx.user_id] || 0) + 1;
          if (tx.status === "success" || tx.status === "paid") {
            const amt = Number(tx.amount) || 0;
            const inTL = amt / 100;
            spentMap[tx.user_id] = (spentMap[tx.user_id] || 0) + inTL;
          }
        }
      });

      // Merge auth users + profiles
      const userMap = new Map<string, AdminUserSummary>();

      authUsers.forEach((u) => {
        userMap.set(u.id, {
          id: u.id,
          email: u.email || "kullanici@memorywedding.com",
          fullName:
            metadataString(u.user_metadata, "full_name") ||
            metadataString(u.user_metadata, "name") ||
            "İsimsiz Kullanıcı",
          avatarUrl: metadataString(u.user_metadata, "avatar_url") ?? null,
          role: adminSet.has(u.id) ? "admin" : "user",
          isActive: true,
          createdAt: u.created_at,
          lastSignInAt: u.last_sign_in_at,
          eventCount: eventCountMap[u.id] || 0,
          orderCount: orderCountMap[u.id] || 0,
          totalSpent: spentMap[u.id] || 0,
        });
      });

      (profiles || []).forEach((p) => {
        const existing = userMap.get(p.id);
        if (existing) {
          if (p.full_name) existing.fullName = p.full_name;
          if (p.avatar_url) existing.avatarUrl = p.avatar_url;
        } else {
          userMap.set(p.id, {
            id: p.id,
            email: "kullanici@memorywedding.com",
            fullName: p.full_name || "İsimsiz Kullanıcı",
            avatarUrl: p.avatar_url,
            role: adminSet.has(p.id) ? "admin" : "user",
            isActive: true,
            createdAt: p.created_at || new Date().toISOString(),
            eventCount: eventCountMap[p.id] || 0,
            orderCount: orderCountMap[p.id] || 0,
            totalSpent: spentMap[p.id] || 0,
          });
        }
      });

      return Array.from(userMap.values());
    } catch (err) {
      console.error("Critical error in getAdminUsersServer", err);
      return [];
    }
  },
);

export const setAdminRoleServer = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        targetUserId: z.string().uuid(),
        targetEmail: z.string().email().optional(),
        grantAdmin: z.boolean(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { user } = await authorizeAdmin(true);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: result, error } = await supabaseAdmin.rpc("set_admin_role_atomic", {
      p_actor_user_id: user.id,
      p_actor_email: user.email || null,
      p_target_user_id: data.targetUserId,
      p_target_email: data.targetEmail || null,
      p_grant_admin: data.grantAdmin,
    });
    if (error) throw error;
    const outcome = result as { success?: boolean; error?: string } | null;
    if (outcome?.success !== true) throw new Error(outcome?.error || "Rol güncellenemedi.");
    return { success: true };
  });
