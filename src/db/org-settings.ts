import * as z from "zod/v4";
import { supabase } from "./supabase.js";

// Virksomhedsindstillinger (public.organization_settings, supabase/027_profile_and_settings.sql): det, der ikke allerede har en
// plads. Navn, CVR, adresse og logo ligger i organizations.theme (tilbuds-PDF'en bruger dem); agenternes egne indstillinger i
// organizations.agent_settings. Gemmes som ét JSON-dokument pr. organisation; manglende felter får standardværdien.

export const AUTONOMY_LEVELS = ["approval", "autonomous", "suggest"] as const;
export const DEFAULT_APPROVAL_LIMIT = 50_000;
export const MAX_APPROVAL_LIMIT = 10_000_000;
export const MAX_DEPARTMENTS = 30;

export const orgSettingsSchema = z.object({
  departments: z.array(z.string().trim().min(1).max(80)).max(MAX_DEPARTMENTS).catch([]).default([]),
  language: z.enum(["da", "en"]).catch("da").default("da"),
  agents: z
    .object({
      // Kræv altid godkendelse over dette beløb (kr. ekskl. moms).
      approvalLimit: z.number().int().min(0).max(MAX_APPROVAL_LIMIT).catch(DEFAULT_APPROVAL_LIMIT).default(DEFAULT_APPROVAL_LIMIT),
      autonomy: z.enum(AUTONOMY_LEVELS).catch("approval").default("approval"),
      defaultApproverId: z.uuid().nullable().catch(null).default(null),
    })
    .catch({ approvalLimit: DEFAULT_APPROVAL_LIMIT, autonomy: "approval", defaultApproverId: null })
    .default({ approvalLimit: DEFAULT_APPROVAL_LIMIT, autonomy: "approval", defaultApproverId: null }),
  // Gemmes, men håndhæves ikke endnu (MFA, SSO og sletning efter 10 år).
  security: z
    .object({ mfa: z.boolean().catch(false).default(false), sso: z.boolean().catch(false).default(false), retention10y: z.boolean().catch(false).default(false) })
    .catch({ mfa: false, sso: false, retention10y: false })
    .default({ mfa: false, sso: false, retention10y: false }),
});
export type OrgSettings = z.output<typeof orgSettingsSchema>;

export const toOrgSettings = (value: unknown): OrgSettings => orgSettingsSchema.parse(value && typeof value === "object" ? value : {});

export async function getOrgSettings(orgId: string): Promise<OrgSettings> {
  const { data, error } = await supabase().from("organization_settings").select("data").eq("org_id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente virksomhedsindstillinger: ${error.message}`);
  return toOrgSettings(data?.data);
}

export async function saveOrgSettings(orgId: string, settings: OrgSettings, updatedBy: string): Promise<OrgSettings> {
  const { data, error } = await supabase()
    .from("organization_settings")
    .upsert({ org_id: orgId, data: settings, updated_at: new Date().toISOString(), updated_by: updatedBy }, { onConflict: "org_id" })
    .select("data")
    .single();
  if (error) throw new Error(`Kunne ikke gemme virksomhedsindstillinger: ${error.message}`);
  return toOrgSettings(data?.data);
}
