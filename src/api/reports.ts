import { Router } from "express";
import { requireSession } from "../auth/session.js";
import { computePortfolioKpis, FX_TO_DKK, getPortfolio } from "../db/portfolio.js";
import type { User } from "../db/users.js";

// Rapporter-modulet: porteføljens nøgletal fra db/portfolio.ts, samme tal som porteføljetools i chatten.
// Kun den indloggede brugers egen organisation; alle beløb i DKK (svenske og tyske omregnet med FX_TO_DKK).
export const reportsRouter = Router();

reportsRouter.get("/api/reports/portfolio", requireSession, async (_req, res, next) => {
  try {
    const orgId = (res.locals.user as User).orgId;
    res.set("Cache-Control", "private, no-store");
    // Uden org eller data: tomt svar, som UI'et viser som "ingen porteføljedata".
    if (!orgId) return void res.json({ as_of: null, kpis: null, quarterly_noi: [], properties: [] });

    const { properties, leases, financials, debt } = await getPortfolio(orgId);
    if (!properties.length) return void res.json({ as_of: null, kpis: null, quarterly_noi: [], properties: [] });
    const k = computePortfolioKpis(properties, leases, financials, debt);

    res.json({
      as_of: k.asOf,
      currency: "DKK",
      kpis: {
        noi: k.noi,
        noi_quarters: k.noiQuarters,
        occupancy: k.occupancy,
        wault: k.wault,
        ltv: k.ltv,
        icr: k.icr,
        property_count: k.propertyCount,
        market_value: k.marketValue,
        area_sqm: k.areaSqm,
        leased_sqm: k.leasedSqm,
        annual_rent: k.annualRent,
        debt: k.debt,
        annual_interest: k.annualInterest,
        loan_count: debt.length,
      },
      quarterly_noi: k.quarterlyNoi,
      properties: k.properties.map(({ property: p, ...m }) => ({
        id: p.id,
        name: p.name,
        address: p.address,
        city: p.city,
        country: p.country,
        property_type: p.propertyType,
        area_sqm: p.areaSqm,
        market_value: m.marketValue,
        local_currency: p.currency,
        market_value_local: p.marketValue,
        noi: m.noi,
        occupancy: m.occupancy,
        leased_sqm: m.leasedSqm,
        wault: m.wault,
        ltv: m.ltv,
        icr: m.icr,
        debt: m.debt,
        quarterly_noi: m.quarterlyNoi,
        leases: leases
          .filter((l) => l.propertyId === p.id)
          .map((l) => ({ tenant_name: l.tenantName, leased_sqm: l.leasedSqm, annual_rent: l.annualRent * FX_TO_DKK[p.currency], lease_end: l.leaseEnd })),
      })),
    });
  } catch (err) {
    next(err);
  }
});
