import { constructionDb } from "./supabase.js";

// Kunder (construction.customers): organisationens egne kunder til sager og tilbud.
// Serveren bruger service-nøglen, så adgang tjekkes her: alle opslag filtrerer på org_id.

export interface Customer {
  id: string;
  orgId: string;
  name: string;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  createdAt: string;
}

export interface CustomerInput {
  name: string;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
}

export type CustomerUpdate = Partial<CustomerInput>;

const COLUMNS = "id, org_id, name, contact_person, email, phone, address, notes, created_at";

function toCustomer(row: any): Customer {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    contactPerson: row.contact_person,
    email: row.email,
    phone: row.phone,
    address: row.address,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

// Kun de felter, der er sat; undefined betyder "uændret".
function toRow(input: CustomerUpdate): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (input.name !== undefined) row.name = input.name;
  if (input.contactPerson !== undefined) row.contact_person = input.contactPerson;
  if (input.email !== undefined) row.email = input.email;
  if (input.phone !== undefined) row.phone = input.phone;
  if (input.address !== undefined) row.address = input.address;
  if (input.notes !== undefined) row.notes = input.notes;
  return row;
}

export async function createCustomer(orgId: string, input: CustomerInput): Promise<Customer> {
  const { data, error } = await constructionDb()
    .from("customers")
    .insert({ ...toRow(input), org_id: orgId })
    .select(COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke oprette kunde: ${error.message}`);
  return toCustomer(data);
}

// Kun til oprydning efter en fejlet oprettelse (connectors/quotes/create-deal.ts), før kunden har nogen sager.
export async function deleteCustomer(orgId: string, customerId: string): Promise<void> {
  const { error } = await constructionDb().from("customers").delete().eq("org_id", orgId).eq("id", customerId);
  if (error) throw new Error(`Kunne ikke slette kunde: ${error.message}`);
}

// Alfabetisk; search matcher delvist på navn eller kontaktperson.
export async function getCustomers(orgId: string, filter: { search?: string } = {}): Promise<Customer[]> {
  let query = constructionDb().from("customers").select(COLUMNS).eq("org_id", orgId);
  if (filter.search) {
    // Komma, parenteser, anførselstegn og backslash har betydning i PostgREST's or-filter.
    const term = filter.search.replace(/[,()*"\\]/g, " ").trim();
    if (term) query = query.or(`name.ilike.*${term}*,contact_person.ilike.*${term}*`);
  }
  const { data, error } = await query.order("name", { ascending: true });
  if (error) throw new Error(`Kunne ikke hente kunder: ${error.message}`);
  return (data ?? []).map(toCustomer);
}

export async function getCustomer(orgId: string, customerId: string): Promise<Customer | null> {
  const { data, error } = await constructionDb().from("customers").select(COLUMNS).eq("org_id", orgId).eq("id", customerId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente kunde: ${error.message}`);
  return data ? toCustomer(data) : null;
}

// null hvis kunden ikke findes i organisationen.
export async function updateCustomer(orgId: string, customerId: string, update: CustomerUpdate): Promise<Customer | null> {
  const row = toRow(update);
  if (!Object.keys(row).length) return getCustomer(orgId, customerId);
  const { data, error } = await constructionDb()
    .from("customers")
    .update(row)
    .eq("org_id", orgId)
    .eq("id", customerId)
    .select(COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere kunde: ${error.message}`);
  return data ? toCustomer(data) : null;
}
