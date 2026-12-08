import CampaignFilter from "../models/CallingDataFiltrationModel.js";
import Contact from "../models/MasterDBModel/contactModel.js";
import Company from "../models/MasterDBModel/companyModel.js";
import Campaign from "../models/campaignModel.js";
import { getDncCompanyIdsForBrand } from "./dncController.js";
import errorHandler from "../utils/index.js";
import CallingData from "../models/callingDataModal.js";
import ClientCompanyList from "../models/clientCompanyList.js";
import ClientMatchEntry from "../models/clientMatchEntryModel.js";
import SharedFilter from "../models/sharedFilter.js";
import XLSX from "xlsx";
import csv from "csvtojson";
import fs from "fs";
import mongoose from "mongoose";
import { cacheGet, cacheSet, cacheDel } from "../services/cache.js";
import {
  createMatchJob,
  updateMatchJob,
  completeMatchJob,
  failMatchJob,
  subscribeMatchJob,
  unsubscribeMatchJob,
} from "../utils/matchJobStore.js";
import { buildDbIndex, matchBatch } from "../services/companyMatcher.js";
import { verifyEmailBatch, BATCH_SIZE as NB_BATCH_SIZE } from "../services/neverBounceService.js";

const { asyncHandler, sendError, sendResponse } = errorHandler;

const getCampaignFiltersByCampaignId = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId } = req.params;

    if (!campaignId) {
      return sendError(next, "Campaign ID is required", 400);
    }

    const filters = await CampaignFilter.find({ campaignId })
      .sort({ revisionNo: -1, createdAt: -1 })
      .lean();

    if (!filters || filters.length === 0) {
      return sendResponse(res, 200, "No campaign filters found", []);
    }

    return sendResponse(res, 200, "Campaign filters fetched successfully", {
      count: filters.length,
      filters,
    });
  } catch (err) {
    return sendError(
      next,
      err.message || "Failed to fetch campaign filters",
      500
    );
  }
});

function buildMongoQuery(filters = [], exclusions = []) {
  const query = {};

  if (filters.length > 0) {
    query.$and = filters.map((f) => {
      if (Array.isArray(f.value)) {
        return { [f.field]: { $in: f.value } };
      }
      return { [f.field]: f.value };
    });
  }

  if (exclusions.length > 0) {
    query.$and = [
      ...(query.$and || []),
      ...exclusions.map((f) => {
        if (Array.isArray(f.value)) {
          return { [f.field]: { $nin: f.value } };
        }
        return { [f.field]: { $ne: f.value } };
      }),
    ];
  }

  return query;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Shared helpers for scalable assignment pipelines
//  (handles crores of records via cursor streaming + pre-lookup sort)
// ─────────────────────────────────────────────────────────────────────────────

/** Contact-doc fields that can be matched/sorted BEFORE $lookup (no join needed) */
const CONTACT_ONLY_FIELDS = new Set([
  "Contact_Country",
  "Contact_State",
  "Contact_Region",
  "Contact_City",
  "Contact_Location_Tier",
  "Job_Function",
  "Job_Seniority",
  "Job_Seniority_Secondary",
  "Job_Seniority_Tertiary",
  "Job_Title",
  "Gender",
  // Denormalized from Company after MasterDB migration
  "Industry",
  "Sub_Industry",
  "Company_Segment",
  "Employees_Range",
  "Turnover_Range",
]);

/** Company fields that require $lookup — mapped to company_info.* */
const COMPANY_FIELD_MAP = {
};

/**
 * $match stage that runs BEFORE $lookup.
 * Covers: discrepency check, contact-only field filters, optional Company_ID filter.
 */
/** Values that should be treated as "blank" for seniority matching */
const SENIORITY_BLANK = [null, "", "Blank"];

function buildPreLookupMatch(filters = [], exclusions = [], companyIds = []) {
  const q = { "discrepencyInData.status": { $ne: true } };

  for (const { field, value } of filters) {
    if (!CONTACT_ONLY_FIELDS.has(field) || !Array.isArray(value) || !value.length) continue;

    if (field === "Job_Seniority") {
      // Match if ANY of the three seniority fields contains the requested value(s)
      q.$and = (q.$and || []).concat({
        $or: [
          { Job_Seniority:           { $in: value, $nin: SENIORITY_BLANK } },
          { Job_Seniority_Secondary: { $in: value, $nin: SENIORITY_BLANK } },
          { Job_Seniority_Tertiary:  { $in: value, $nin: SENIORITY_BLANK } },
        ],
      });
    } else {
      q[field] = { $in: value };
    }
  }
  for (const { field, value } of exclusions) {
    if (!CONTACT_ONLY_FIELDS.has(field) || !Array.isArray(value) || !value.length) continue;

    if (field === "Job_Seniority") {
      // Exclude only if ALL three seniority fields are NOT in the exclusion list (or blank)
      q.$and = (q.$and || []).concat({
        Job_Seniority:           { $nin: value },
        Job_Seniority_Secondary: { $nin: value },
        Job_Seniority_Tertiary:  { $nin: value },
      });
    } else {
      if (q[field]) {
        q.$and = (q.$and || []).concat({ [field]: { $nin: value } });
      } else {
        q[field] = { $nin: value };
      }
    }
  }
  if (companyIds.length > 0) {
    q.Company_ID = {
      $in: companyIds.map((id) => new mongoose.Types.ObjectId(id)),
    };
  }
  return q;
}

/**
 * $match stage that runs AFTER $lookup + $unwind.
 * Covers: company-mapped field filters/exclusions.
 */
function buildPostLookupMatch(filters = [], exclusions = []) {
  const q = {};
  for (const { field, value } of filters) {
    const mapped = COMPANY_FIELD_MAP[field];
    if (mapped && Array.isArray(value) && value.length)
      q[mapped] = { $in: value };
  }
  for (const { field, value } of exclusions) {
    const mapped = COMPANY_FIELD_MAP[field];
    if (mapped && Array.isArray(value) && value.length)
      q[mapped] = { $nin: value };
  }
  return q;
}

/** Only the fields needed for CallingData mapping — keeps cursor docs lean */
const ASSIGN_PROJECT = {
  Contact_ID: 1,
  Contact_Source: 1,
  Contact_Create_Date: 1,
  Salutation: 1,
  First_Name: 1,
  Last_Name: 1,
  Full_Name: 1,
  Gender: 1,
  Job_Title: 1,
  Job_Seniority: 1,
  Job_Seniority_Secondary: 1,
  Job_Seniority_Tertiary: 1,
  Job_Function: 1,
  Contact_Address_1: 1,
  Contact_Address_2: 1,
  Contact_Address_3: 1,
  Contact_City: 1,
  Contact_Pin: 1,
  Contact_State: 1,
  Contact_Region: 1,
  Contact_Country: 1,
  Contact_STD_ISD_Code: 1,
  Contact_Location_Tier: 1,
  Contact_Direct_Phone1: 1,
  Contact_Direct_Phone2: 1,
  Contact_Extn_No: 1,
  Mobile_No: 1,
  Office_Email_1: 1,
  Office_Email_2: 1,
  Personal_Email1: 1,
  Personal_Email2: 1,
  Contact_LinkedIn_Profile: 1,
  Unsubscribe_Flag: 1,
  Unsubscribe_Account_Tag: 1,
  DND_Flag: 1,
  DND_Account_Tag: 1,
  Last_Engagement_Details: 1,
  EngagementPoints: 1,
  never_bounce: 1,
  "company_info._id": 1,
  "company_info.Company_Name": 1,
  "company_info.Company_ID_Kestone": 1,
  // "company_info.Affinity_ID_Dell": 1,
  // "company_info.Company_ID_Google": 1,
  "company_info.Company_Source": 1,
  "company_info.Year_Founded": 1,
  "company_info.Turnover_Range": 1,
  "company_info.Employees_Range": 1,
  "company_info.Industry": 1,
  "company_info.Sub_Industry": 1,
  "company_info.Company_Segment": 1,
  "company_info.Website": 1,
  "company_info.Company_LinkedIn_Profile": 1,
  "company_info.Company_Phone1": 1,
  "company_info.Company_Phone2": 1,
};

/**
 * Build the optimised assignment pipeline:
 *   $match (contact fields only)         ← uses indexes, small docs
 *   $lookup + $unwind (companies)
 *   $match (company fields, if any)
 *   $project (only needed fields)
 *
 * $sort removed — exceeds MongoDB 32MB in-memory limit on large collections.
 * All contacts are inserted regardless, so order does not affect result data.
 */
function buildAssignPipeline(preLookupMatch, postLookupMatch) {
  const pipeline = [
    { $match: preLookupMatch },
    {
      $lookup: {
        from: "companies",
        localField: "Company_ID",
        foreignField: "_id",
        as: "company_info",
      },
    },
    { $unwind: { path: "$company_info", preserveNullAndEmptyArrays: true } },
  ];
  if (Object.keys(postLookupMatch).length > 0) {
    pipeline.push({ $match: postLookupMatch });
  }
  pipeline.push({ $project: ASSIGN_PROJECT });
  return pipeline;
}

/** Map one aggregation row → CallingData insert document */
function mapContactToEntry(
  row,
  {
    campaignId,
    uploadedBy,
    batchLabel,
    dataSourceType,
    source,
    companyMetaMap = {},
  }
) {
  const companyIdStr = row.company_info?._id
    ? String(row.company_info._id)
    : "";
  const meta = companyMetaMap[companyIdStr] || {};
  return {
    CampaignId: new mongoose.Types.ObjectId(campaignId),
    UploadedBy: new mongoose.Types.ObjectId(uploadedBy),
    source,
    batch: batchLabel,
    dataSourceType,
    Contact_ID: row.Contact_ID,
    Contact_Source: row.Contact_Source,
    Contact_Create_Date: row.Contact_Create_Date,
    Salutation: row.Salutation,
    First_Name: row.First_Name,
    Last_Name: row.Last_Name,
    Full_Name: row.Full_Name,
    Gender: row.Gender,
    Job_Title: row.Job_Title,
    Job_Seniority: row.Job_Seniority,
    Job_Seniority_Secondary: row.Job_Seniority_Secondary,
    Job_Seniority_Tertiary: row.Job_Seniority_Tertiary,
    Job_Function: row.Job_Function,
    Contact_Address_1: row.Contact_Address_1,
    Contact_Address_2: row.Contact_Address_2,
    Contact_Address_3: row.Contact_Address_3,
    Contact_City: row.Contact_City,
    Contact_Pin: row.Contact_Pin,
    Contact_State: row.Contact_State,
    Contact_Region: row.Contact_Region,
    Contact_Country: row.Contact_Country,
    Contact_STD_ISD_Code: row.Contact_STD_ISD_Code,
    Contact_Location_Tier: row.Contact_Location_Tier,
    Contact_Direct_Phone1: row.Contact_Direct_Phone1,
    Contact_Direct_Phone2: row.Contact_Direct_Phone2,
    Contact_Extn_No: row.Contact_Extn_No,
    Mobile_No: row.Mobile_No,
    Office_Email_1: row.Office_Email_1,
    Office_Email_2: row.Office_Email_2,
    Personal_Email1: row.Personal_Email1,
    Personal_Email2: row.Personal_Email2,
    Contact_LinkedIn_Profile: row.Contact_LinkedIn_Profile,
    Unsubscribe_Flag: row.Unsubscribe_Flag,
    Unsubscribe_Account_Tag: row.Unsubscribe_Account_Tag,
    DND_Flag: row.DND_Flag,
    DND_Account_Tag: row.DND_Account_Tag,
    Telecalling_Remarks: row.Last_Engagement_Details?.Telecalling_Remarks || "",
    Last_Engagement_Details: row.Last_Engagement_Details || {},
    Company_ID: row.company_info?._id || null,
    Company_Name: row.company_info?.Company_Name || "",
    Company_ID_Kestone: row.company_info?.Company_ID_Kestone || "",
    // Affinity_ID_Dell: row.company_info?.Affinity_ID_Dell || "",
    // Company_ID_Google: row.company_info?.Company_ID_Google || "",
    Company_Source: row.company_info?.Company_Source || "",
    Year_Founded: row.company_info?.Year_Founded || "",
    Turnover_Range: row.company_info?.Turnover_Range || "",
    Employees_Range: row.company_info?.Employees_Range || "",
    Industry: row.company_info?.Industry || "",
    Sub_Industry: row.company_info?.Sub_Industry || "",
    Company_Segment: row.company_info?.Company_Segment || "",
    Website: row.company_info?.Website || "",
    Company_LinkedIn_Profile: row.company_info?.Company_LinkedIn_Profile || "",
    Company_Phone1: row.company_info?.Company_Phone1 || "",
    Company_Phone2: row.company_info?.Company_Phone2 || "",
    EngagementPoints: row.EngagementPoints,
    clientInfo: {
      companySpecificId: meta.companySpecificId || "",
      segment: meta.segment || "",
      clientCompanyName: meta.clientCompanyName || "",
      masterDbMatchedCompanyName: meta.masterDbMatchedCompanyName || "",
    },
    never_bounce: row.never_bounce || [],
  };
}

/**
 * Per-chunk dedup + insertMany.
 * Querying CallingData in chunks avoids loading all Contact_IDs into memory.
 */
async function insertContactsChunk(entries, campaignId) {
  if (!entries.length) return { inserted: 0, duplicates: 0 };

  const contactIds = entries.map((e) => e.Contact_ID).filter(Boolean);
  const existing = await CallingData.find(
    { CampaignId: campaignId, Contact_ID: { $in: contactIds } },
    { Contact_ID: 1 }
  ).lean();

  const existingSet = new Set(existing.map((e) => e.Contact_ID));
  const unique = entries.filter((e) => !existingSet.has(e.Contact_ID));

  if (!unique.length) return { inserted: 0, duplicates: entries.length };

  try {
    await CallingData.insertMany(unique, { ordered: false });
    return {
      inserted: unique.length,
      duplicates: entries.length - unique.length,
    };
  } catch (err) {
    console.error("[insertContactsChunk] insertMany error:", err.message);
    return { inserted: 0, duplicates: entries.length };
  }
}

/**
 * Stream-process aggregation cursor in chunks of 1000.
 * Never loads more than CHUNK_SIZE docs into Node.js heap at once.
 * allowDiskUse: true lets MongoDB spill sorts/lookups to disk — no 32MB limit.
 */
async function streamInsertContacts(pipeline, opts) {
  const CHUNK_SIZE = 1000;
  const cursor = Contact.collection.aggregate(pipeline, { allowDiskUse: true });

  let chunk = [];
  let insertedCount = 0;
  let duplicateCount = 0;
  let totalProcessed = 0;

  for await (const row of cursor) {
    chunk.push(mapContactToEntry(row, opts));
    if (chunk.length >= CHUNK_SIZE) {
      const { inserted, duplicates } = await insertContactsChunk(
        chunk,
        opts.campaignId
      );
      insertedCount += inserted;
      duplicateCount += duplicates;
      totalProcessed += chunk.length;
      chunk = [];
    }
  }
  if (chunk.length > 0) {
    const { inserted, duplicates } = await insertContactsChunk(
      chunk,
      opts.campaignId
    );
    insertedCount += inserted;
    duplicateCount += duplicates;
    totalProcessed += chunk.length;
  }

  return { totalProcessed, insertedCount, duplicateCount };
}

const callingDataFilterOld = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId, filters = [], exclusions = [], datatype } = req.body;

    if (!campaignId) {
      return sendError(next, "Campaign ID is required", 400);
    }
    if (!datatype) {
      return sendError(next, "Data Type is required", 400);
    }

    const fieldMapping = {
      // Contact_Country: "Contact_Country",
      // Contact_Region: "Contact_Region",
      // Job_Function: "Job_Function",
      // Job_Seniority: "Job_Seniority",
      // Industry: "company_info.Industry",
      // Employees_Range: "company_info.Employees_Range",
      Industry: "company_info.Industry",
      Sub_Industry: "company_info.Sub_Industry",
      Company_Segment: "company_info.Company_Segment",
      Employees_Range: "company_info.Employees_Range",
      Turnover_Range: "company_info.Turnover_Range",
      Contact_Country: "Contact_Country",
      Contact_State: "Contact_State",
      Contact_Region: "Contact_Region",
      Contact_City: "Contact_City",
      Contact_Location_Tier: "Contact_Location_Tier",
      Job_Function: "Job_Function",
      Job_Seniority: "Job_Seniority",
      Gender: "Gender",
    };

    const buildMongoQuery = (filtersArr, operator = "$in") => {
      const q = {};
      filtersArr.forEach(({ field, value }) => {
        if (!Array.isArray(value) || !value.length) return;
        if (field === "Job_Seniority") {
          if (operator === "$in") {
            q.$or = [
              { Job_Seniority:           { $in: value } },
              { Job_Seniority_Secondary: { $in: value } },
              { Job_Seniority_Tertiary:  { $in: value } },
            ];
          } else {
            q.Job_Seniority           = { $nin: value };
            q.Job_Seniority_Secondary = { $nin: value };
            q.Job_Seniority_Tertiary  = { $nin: value };
          }
          return;
        }
        const mappedField = fieldMapping[field] || field;
        q[mappedField] = { [operator]: value };
      });
      return q;
    };

    const includeQuery = buildMongoQuery(filters, "$in");
    const excludeQuery = buildMongoQuery(exclusions, "$nin");

    req.setTimeout(300000);

    const statsPipeline = [
      {
        $lookup: {
          from: "companies",
          localField: "Company_ID",
          foreignField: "_id",
          as: "company_info",
        },
      },
      {
        $unwind: {
          path: "$company_info",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $match: {
          "discrepencyInData.status": { $ne: true },
          ...includeQuery,
          ...excludeQuery,
        },
      },
      { $group: { _id: null, totalContacts: { $sum: 1 } } },
    ];

    const [statsResult, uniqueCompaniesCount] = await Promise.all([
      Contact.aggregate(statsPipeline),
      Contact.aggregate([
        {
          $lookup: {
            from: "companies",
            localField: "Company_ID",
            foreignField: "_id",
            as: "company_info",
          },
        },
        {
          $unwind: { path: "$company_info", preserveNullAndEmptyArrays: true },
        },
        {
          $match: {
            "discrepencyInData.status": { $ne: true },
            ...includeQuery,
            ...excludeQuery,
          },
        },
        { $group: { _id: "$Company_ID" } },
        { $count: "uniqueCompanies" },
      ]),
    ]);

    const stats = statsResult[0] || { totalContacts: 0 };
    const uniqueCompanies = uniqueCompaniesCount[0]?.uniqueCompanies || 0;

    const formattedStats = {
      totalContacts: stats.totalContacts,
      uniqueCompanies,
    };

    const filteredData = {
      contactCount: stats.totalContacts,
      summary: formattedStats,
      contacts: [],
    };

    const lastFilter = await CampaignFilter.findOne({ campaignId }).sort({
      revisionNo: -1,
    });

    let revisionNo = 1;
    let listName = "List1";
    if (lastFilter) {
      revisionNo = lastFilter.revisionNo + 1;
      listName = `List${revisionNo}`;
    }

    const campaignFilter = await CampaignFilter.create({
      campaignId,
      filters,
      exclusions,
      revisionNo,
      listName,
      filteredData,
      dataType: datatype,
      contactCount: stats.totalContacts,
      status: "Pending",
    });
    await Campaign.findByIdAndUpdate(campaignId, { stage: "Filtered" });

    return sendResponse(
      res,
      200,
      "Campaign Industry vs Job_Seniority stats generated successfully",
      {
        filteredData,
        campaignFilterId: campaignFilter._id,
        revisionNo,
        listName,
      }
    );
  } catch (err) {
    console.error("Campaign filter error:", err);
    return sendError(
      next,
      err.message || "Failed to create campaign filter",
      500
    );
  }
});
const callingDataFilter = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId, filters = [], exclusions = [], datatype } = req.body;

    if (!campaignId) {
      return sendError(next, "Campaign ID is required", 400);
    }
    if (!datatype) {
      return sendError(next, "Data Type is required", 400);
    }

    const fieldMapping = {
      Industry: "company_info.Industry",
      Sub_Industry: "company_info.Sub_Industry",
      Company_Segment: "company_info.Company_Segment",
      Employees_Range: "company_info.Employees_Range",
      Turnover_Range: "company_info.Turnover_Range",
      Contact_Country: "Contact_Country",
      Contact_State: "Contact_State",
      Contact_Region: "Contact_Region",
      Contact_City: "Contact_City",
      Contact_Location_Tier: "Contact_Location_Tier",
      Job_Function: "Job_Function",
      Job_Seniority: "Job_Seniority",
      Job_Title: "Job_Title",
      Gender: "Gender",
    };

    const buildMongoQuery = (filtersArr, operator = "$in") => {
      const q = {};
      filtersArr.forEach(({ field, value }) => {
        if (!Array.isArray(value) || !value.length) return;
        if (field === "Job_Seniority") {
          if (operator === "$in") {
            q.$or = [
              { Job_Seniority:           { $in: value } },
              { Job_Seniority_Secondary: { $in: value } },
              { Job_Seniority_Tertiary:  { $in: value } },
            ];
          } else {
            q.Job_Seniority           = { $nin: value };
            q.Job_Seniority_Secondary = { $nin: value };
            q.Job_Seniority_Tertiary  = { $nin: value };
          }
          return;
        }
        const mappedField = fieldMapping[field] || field;
        q[mappedField] = { [operator]: value };
      });
      return q;
    };

    const includeQuery = buildMongoQuery(filters, "$in");
    const excludeQuery = buildMongoQuery(exclusions, "$nin");

    // DNC exclusion: fetch company IDs to exclude for this campaign's brand
    const campaign = await Campaign.findById(campaignId).select("brandName").lean();
    const dncIds   = await getDncCompanyIdsForBrand(campaign?.brandName);
    const dncPreStage = dncIds.length > 0
      ? [{ $match: { Company_ID: { $nin: dncIds } } }]
      : [];

    req.setTimeout(300000);

    // ================= PIPELINE =================
    const statsPipeline = [
      ...dncPreStage,
      {
        $lookup: {
          from: "companies",
          localField: "Company_ID",
          foreignField: "_id",
          as: "company_info",
        },
      },
      {
        $unwind: {
          path: "$company_info",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $match: {
          "discrepencyInData.status": { $ne: true },
          ...includeQuery,
          ...excludeQuery,
        },
      },
      { $group: { _id: null, totalContacts: { $sum: 1 } } },
    ];

    // ================= EXECUTE =================
    const [statsResult, uniqueCompaniesCount] = await Promise.all([
      Contact.aggregate(statsPipeline, { allowDiskUse: true }),

      Contact.aggregate(
        [
          ...dncPreStage,
          {
            $lookup: {
              from: "companies",
              localField: "Company_ID",
              foreignField: "_id",
              as: "company_info",
            },
          },
          {
            $unwind: {
              path: "$company_info",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $match: {
              "discrepencyInData.status": { $ne: true },
              ...includeQuery,
              ...excludeQuery,
            },
          },
          { $group: { _id: "$Company_ID" } },
          { $count: "uniqueCompanies" },
        ],
        { allowDiskUse: true }
      ),
    ]);

    const stats = statsResult[0] || { totalContacts: 0 };
    const uniqueCompanies = uniqueCompaniesCount[0]?.uniqueCompanies || 0;

    // ================= FINAL FORMAT =================
    const formattedStats = {
      totalContacts: stats.totalContacts,
      uniqueCompanies,
    };

    const filteredData = {
      contactCount: stats.totalContacts,
      summary: formattedStats,
      contacts: [],
    };

    // ================= SAVE =================
    const lastFilter = await CampaignFilter.findOne({ campaignId }).sort({
      revisionNo: -1,
    });

    let revisionNo = 1;
    let listName = "List1";

    if (lastFilter) {
      revisionNo = lastFilter.revisionNo + 1;
      listName = `List${revisionNo}`;
    }

    const campaignFilter = await CampaignFilter.create({
      campaignId,
      filters,
      exclusions,
      revisionNo,
      listName,
      filteredData,
      dataType: datatype,
      contactCount: stats.totalContacts,
      status: "Pending",
    });

    await Campaign.findByIdAndUpdate(campaignId, { stage: "Filtered" });

    return sendResponse(
      res,
      200,
      "Industry vs Job Seniority stats generated successfully",
      {
        filteredData,
        campaignFilterId: campaignFilter._id,
        revisionNo,
        listName,
      }
    );
  } catch (err) {
    console.error("Campaign filter error:", err);
    return sendError(
      next,
      err.message || "Failed to create campaign filter",
      500
    );
  }
});

const callingDataFilterLightweight = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId, filters = [], exclusions = [] } = req.body;

    if (!campaignId) {
      return sendError(next, "Campaign ID is required", 400);
    }

    const query = buildMongoQuery(filters, exclusions);

    // Simplified aggregation for basic stats
    const basicStatsPipeline = [
      { $match: query },
      {
        $lookup: {
          from: "companies",
          localField: "company_id",
          foreignField: "_id",
          as: "company_info",
        },
      },
      {
        $unwind: {
          path: "$company_info",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $group: {
          _id: null,
          totalContacts: { $sum: 1 },
          uniqueCompanies: { $addToSet: "$company_id" },

          // Profile breakdown
          profileCounts: {
            $push: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$profile", null] },
                    { $ne: ["$profile", ""] },
                  ],
                },
                "$profile",
                {
                  $cond: [
                    {
                      $and: [
                        { $ne: ["$job_title", null] },
                        { $ne: ["$job_title", ""] },
                      ],
                    },
                    "$job_title",
                    "Unknown",
                  ],
                },
              ],
            },
          },

          // Industry breakdown
          industryCounts: {
            $push: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$company_info.industry", null] },
                    { $ne: ["$company_info.industry", ""] },
                  ],
                },
                "$company_info.industry",
                "Unknown",
              ],
            },
          },
        },
      },
      {
        $project: {
          _id: 0,
          totalContacts: 1,
          uniqueCompanies: { $size: "$uniqueCompanies" },

          // Convert arrays to frequency counts
          profileBreakdown: {
            $reduce: {
              input: "$profileCounts",
              initialValue: {},
              in: {
                $mergeObjects: [
                  "$$value",
                  {
                    $let: {
                      vars: { key: "$$this" },
                      in: {
                        $arrayToObject: [
                          [
                            {
                              k: "$$key",
                              v: {
                                $add: [
                                  {
                                    $ifNull: [
                                      {
                                        $getField: {
                                          field: "$$key",
                                          input: "$$value",
                                        },
                                      },
                                      0,
                                    ],
                                  },
                                  1,
                                ],
                              },
                            },
                          ],
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },

          industryBreakdown: {
            $reduce: {
              input: "$industryCounts",
              initialValue: {},
              in: {
                $mergeObjects: [
                  "$$value",
                  {
                    $let: {
                      vars: { key: "$$this" },
                      in: {
                        $arrayToObject: [
                          [
                            {
                              k: "$$key",
                              v: {
                                $add: [
                                  {
                                    $ifNull: [
                                      {
                                        $getField: {
                                          field: "$$key",
                                          input: "$$value",
                                        },
                                      },
                                      0,
                                    ],
                                  },
                                  1,
                                ],
                              },
                            },
                          ],
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    ];

    const result = await Contact.aggregate(basicStatsPipeline);
    const stats = result[0] || {
      totalContacts: 0,
      uniqueCompanies: 0,
      profileBreakdown: {},
      industryBreakdown: {},
    };

    const filteredData = {
      // contactCount: stats.totalContacts,
      summary: {
        totalContacts: stats.totalContacts,
        uniqueCompanies: stats.uniqueCompanies,
        profileBreakdown: stats.profileBreakdown,
        industryBreakdown: stats.industryBreakdown,
      },
      // contacts: [],
    };

    const campaignFilter = await CampaignFilter.create({
      campaignId,
      filters,
      exclusions,
      revisionNo: 1,
      contactCount: stats.totalContacts,
      status: "Pending",
    });

    return sendResponse(
      res,
      200,
      "Basic campaign filter statistics generated",
      {
        filteredData,
        campaignFilterId: campaignFilter._id,
      }
    );
  } catch (err) {
    console.error("Basic campaign filter error:", err);
    return sendError(
      next,
      err.message || "Failed to create basic campaign filter",
      500
    );
  }
});
const getPrevCampFiltersByCampaignId = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId } = req.params;
    if (!campaignId) {
      return sendError(next, "Camapign Id is required", 400);
    }
    const campaignData = await Campaign.findById(campaignId).lean();
    if (!campaignData) {
      return sendError(next, "No Data found for this campaignId", 400);
    }
    const dataSourceType = campaignData.dataSourceType;
    const filters = await CampaignFilter.find({
      campaignId,
      dataType: dataSourceType,
    })
      .sort({ revisionNo: 1, createdAt: 1 })
      .lean();
    return sendResponse(res, 200, "Campaign filters fetched successfully", {
      count: filters.length,
      filters,
    });
  } catch (err) {
    console.error("Error fetching previous campaign filters", err);
    return sendError(
      next,
      err.message || "Failed to fetch campaign filters",
      500
    );
  }
});

// ── Company matching helpers ──────────────────────────────────────────────────

/** Yield to the event loop between batches so SSE events can flush */
const yieldControl = () => new Promise((resolve) => setImmediate(resolve));

// ── In-memory caches ──────────────────────────────────────────────────────────

/**
 * DB company index cache (shared across all requests).
 * Loading + indexing 3.7 lakh companies takes ~3s; we rebuild at most every 30 min.
 */
let _dbIndexCache = null;
let _dbIndexCacheTime = 0;
const DB_INDEX_TTL_MS = 30 * 60 * 1000; // 30 minutes

const getOrBuildDbIndex = async () => {
  const now = Date.now();
  if (_dbIndexCache && now - _dbIndexCacheTime < DB_INDEX_TTL_MS) {
    return _dbIndexCache;
  }
  const allDbCompanies = await Company.find(
    {},
    { _id: 1, Company_Name: 1 }
  ).lean();
  // buildDbIndex constructs all 6 lookup maps + TF-IDF vectors in one pass
  _dbIndexCache = buildDbIndex(allDbCompanies);
  _dbIndexCacheTime = now;
  return _dbIndexCache;
};

/**
 * Match result cache (per campaignId).
 * Populated by runCompanyMatchJob so getClientMatchData returns instantly.
 * Invalidated when a new upload starts for the same campaignId.
 * TTL: 2 hours.
 */
const _matchResultCache = new Map(); // campaignId (string) → { result, approvedIds, rejectedIds, cachedAt }
const RESULT_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

const REDIS_MATCH_KEY = (campaignId) => `clientMatch:${campaignId}`;
const REDIS_MATCH_TTL = 2 * 60 * 60; // 2 hours — same as in-memory TTL

const getCachedMatchResult = async (campaignId) => {
  // 1. In-memory first (fastest)
  const entry = _matchResultCache.get(String(campaignId));
  if (entry) {
    if (Date.now() - entry.cachedAt > RESULT_CACHE_TTL_MS) {
      _matchResultCache.delete(String(campaignId));
    } else {
      return entry;
    }
  }
  // 2. Redis fallback (survives restarts)
  const redisEntry = await cacheGet(REDIS_MATCH_KEY(campaignId));
  if (redisEntry) {
    // Restore to in-memory so next call is instant
    _matchResultCache.set(String(campaignId), { ...redisEntry, cachedAt: Date.now() });
    return redisEntry;
  }
  return null;
};

const setCachedMatchResult = (campaignId, result) => {
  const entry = { ...result, cachedAt: Date.now() };
  _matchResultCache.set(String(campaignId), entry);
  // Write to Redis async — non-blocking, failure is safe
  cacheSet(REDIS_MATCH_KEY(campaignId), entry, REDIS_MATCH_TTL);
};

const invalidateMatchResultCache = (campaignId) => {
  // Only clear caches. Never delete DB records here — that would
  // wipe all history before the new session is even persisted.
  _matchResultCache.delete(String(campaignId));
  cacheDel(REDIS_MATCH_KEY(campaignId));
};

// ── Persistent DB helpers (survive server restarts) ───────────────────────────

// Flat-collection insert batch size (avoids building one giant array in memory)
const ENTRY_BATCH = 500;
// Rows per page returned by getClientMatchData — matches frontend default rowsPerPage
const MATCH_PAGE_SIZE = 100;

/**
 * Returns true when the dataset is too large to cache as arrays in memory.
 * notMatched entries are always stream-persisted to DB (never cached as arrays),
 * so only completelyMatched size matters for the cache OOM check.
 * ~150 bytes per complete entry → 25 MB cap = ~166 K entries. Well above 50 K limit.
 */
const isResultTooLarge = ({
  completeCount = 0,
  duplicatesCount = 0,
} = {}) =>
  completeCount * 150 + duplicatesCount * 50 > 25_000_000;

/**
 * Persist match results to the flat ClientMatchEntry collection.
 * Streams inserts in small batches so we never build a giant in-memory array —
 * prevents the OOM crash that plagued the old bulkWrite-all-chunks approach.
 */
const persistToEntryCollection = async (
  campaignId,
  {
    completelyMatched,
    partiallyMatched,
    notMatched,
    duplicates = [],
    dncMatched = [],
    uploadSession,
    counts,
  }
) => {
  const base = { campaignId, dataType: "Client", uploadSession };

  // Meta doc first — stores counts so history tabs work without loading all entries
  await ClientMatchEntry.findOneAndUpdate(
    { campaignId, dataType: "Client", uploadSession, matchType: "meta" },
    { $set: { ...base, matchType: "meta", counts } },
    { upsert: true, new: true }
  );

  // Stream-insert complete entries
  for (let i = 0; i < completelyMatched.length; i += ENTRY_BATCH) {
    const batch = completelyMatched.slice(i, i + ENTRY_BATCH).map((e) => ({
      ...base,
      matchType: "complete",
      inputName: e.matchedWith || "",
      clientCompanyName: e.clientCompanyName || "",
      companySpecificId: e.companySpecificId || "",
      segment: e.segment || "",
      companyId: e._id,
      companyName: e.Company_Name,
      matchedWith: e.matchedWith || "",
    }));
    await ClientMatchEntry.insertMany(batch, { ordered: false });
    await yieldControl();
  }

  // Stream-insert partial entries
  for (let i = 0; i < partiallyMatched.length; i += ENTRY_BATCH) {
    const batch = partiallyMatched.slice(i, i + ENTRY_BATCH).map((e) => ({
      ...base,
      matchType: "partial",
      inputName: e.input || e.inputName || "",
      clientCompanyName: e.clientCompanyName || "",
      companySpecificId: e.companySpecificId || "",
      segment: e.segment || "",
      suggestions: e.suggestions || [],
    }));
    await ClientMatchEntry.insertMany(batch, { ordered: false });
    await yieldControl();
  }

  // Stream-insert notMatched entries (larger batches — now objects with all 4 fields)
  const NM_BATCH = ENTRY_BATCH * 4;
  for (let i = 0; i < notMatched.length; i += NM_BATCH) {
    const batch = notMatched.slice(i, i + NM_BATCH).map((entry) => ({
      ...base,
      matchType: "notMatched",
      inputName: typeof entry === "string" ? entry : (entry?.inputName || ""),
      clientCompanyName: typeof entry === "string" ? "" : (entry?.clientCompanyName || ""),
      companySpecificId: typeof entry === "string" ? "" : (entry?.companySpecificId || ""),
      segment: typeof entry === "string" ? "" : (entry?.segment || ""),
    }));
    await ClientMatchEntry.insertMany(batch, { ordered: false });
    await yieldControl();
  }

  // Stream-insert duplicate entries (user-declared duplicates from upload)
  for (let i = 0; i < duplicates.length; i += ENTRY_BATCH) {
    const batch = duplicates.slice(i, i + ENTRY_BATCH).map((e) => ({
      ...base,
      matchType: "duplicate",
      inputName: e.name || e.inputName || "",
      clientCompanyName: e.clientCompanyName || "",
      companySpecificId: e.companySpecificId || "",
      segment: e.segment || "",
    }));
    await ClientMatchEntry.insertMany(batch, { ordered: false });
    await yieldControl();
  }

  // Stream-insert DNC entries — store client name only, no MasterDB data needed
  for (let i = 0; i < dncMatched.length; i += ENTRY_BATCH) {
    const batch = dncMatched.slice(i, i + ENTRY_BATCH).map((e) => ({
      ...base,
      matchType: "dnc",
      inputName: e.clientCompanyName || e.matchedWith || "",
      clientCompanyName: e.clientCompanyName || "",
      companySpecificId: e.companySpecificId || "",
      segment: e.segment || "",
    }));
    await ClientMatchEntry.insertMany(batch, { ordered: false });
    await yieldControl();
  }

  console.log(
    `[MatchEntry] Persisted session ${uploadSession} — C:${counts.completeCount} N:${counts.notMatchedCount} D:${counts.duplicatesCount}`
  );

  // Backfill uploadHistory into cache so the next getClientMatchData call doesn't
  // need an extra DB query for history tabs.
  const history = await loadUploadHistoryFromEntry(campaignId, uploadSession);
  const existing = _matchResultCache.get(String(campaignId));
  if (existing) {
    _matchResultCache.set(String(campaignId), {
      ...existing,
      uploadHistory: history,
    });
  }
};

/**
 * Load upload history from the new flat ClientMatchEntry collection.
 * Returns array of session metadata sorted newest-first, excluding currentSession.
 */
const loadUploadHistoryFromEntry = async (campaignId, currentSession) => {
  const metaDocs = await ClientMatchEntry.find({
    campaignId,
    dataType: "Client",
    matchType: "meta",
    ...(currentSession ? { uploadSession: { $ne: currentSession } } : {}),
  })
    .sort({ uploadSession: -1 })
    .select("uploadSession counts")
    .lean();

  return metaDocs.map((d) => ({
    uploadSession: d.uploadSession,
    uploadedAt: d.uploadSession,
    completeCount: d.counts?.completeCount ?? 0,
    partialCount: d.counts?.partialCount ?? 0,
    notMatchedCount: d.counts?.notMatchedCount ?? 0,
    duplicatesCount: d.counts?.duplicatesCount ?? 0,
  }));
};

/**
 * Load the latest upload session from the new flat ClientMatchEntry collection.
 * Returns null when no data exists in ClientMatchEntry.
 * Returns { tooLarge: true, counts, uploadHistory } for very large datasets.
 */
const loadMatchResultFromEntry = async (campaignId) => {
  const meta = await ClientMatchEntry.findOne({
    campaignId,
    dataType: "Client",
    matchType: "meta",
  })
    .sort({ uploadSession: -1 })
    .select("uploadSession counts")
    .lean();

  if (!meta) return null;

  const { uploadSession, counts = {} } = meta;

  // Check tooLarge BEFORE running any more queries — avoids loading GBs of data
  if (isResultTooLarge(counts)) {
    const uploadHistory = await loadUploadHistoryFromEntry(
      campaignId,
      uploadSession
    );
    return {
      tooLarge: true,
      uploadSession,
      completelyMatchedCount: counts.completeCount ?? 0,
      partiallyMatchedCount: counts.partialCount ?? 0,
      notMatchedCount: counts.notMatchedCount ?? 0,
      duplicatesCount: counts.duplicatesCount ?? 0,
      uploadHistory,
    };
  }

  // Run all queries in a single parallel round-trip.
  const PG = MATCH_PAGE_SIZE;
  const needAllComplete = (counts.completeCount ?? 0) > PG;
  const completeBase = { campaignId, dataType: "Client", uploadSession, matchType: "complete" };

  const [uploadHistory, completeDocs, allCompleteRaw, notMatchedRaw, duplicateRaw, dncRaw] = await Promise.all([
    loadUploadHistoryFromEntry(campaignId, uploadSession),
    ClientMatchEntry.find(completeBase)
      .select("companyId companyName matchedWith inputName companySpecificId segment clientCompanyName")
      .limit(PG + 1)
      .lean(),
    needAllComplete
      ? ClientMatchEntry.find(completeBase)
          .select("companyId companyName companySpecificId segment clientCompanyName")
          .lean()
      : Promise.resolve(null),
    ClientMatchEntry.find({ campaignId, dataType: "Client", uploadSession, matchType: "notMatched" })
      .select("inputName clientCompanyName companySpecificId segment remark")
      .limit(PG + 1)
      .lean(),
    ClientMatchEntry.find({ campaignId, dataType: "Client", uploadSession, matchType: "duplicate" })
      .select("inputName clientCompanyName companySpecificId segment")
      .limit(PG + 1)
      .lean(),
    ClientMatchEntry.find({ campaignId, dataType: "Client", uploadSession, matchType: "dnc" })
      .select("inputName clientCompanyName companySpecificId segment")
      .limit(PG + 1)
      .lean(),
  ]);

  const completeHasMore = completeDocs.length > PG;
  const notMatchedHasMore = notMatchedRaw.length > PG;
  const duplicatesCount = counts.duplicatesCount ?? 0;
  const duplicatesHasMore = duplicateRaw.length > PG;
  const dncHasMore = dncRaw.length > PG;

  const mapCompleteDoc = (d) => ({
    _id: d.companyId,
    Company_Name: d.companyName,
    matchedWith: d.matchedWith || d.inputName,
    companySpecificId: d.companySpecificId || "",
    segment: d.segment || "",
    clientCompanyName: d.clientCompanyName || "",
  });

  return {
    uploadSession,
    uploadHistory,
    completeCount: counts.completeCount ?? 0,
    dncCount: counts.dncCount ?? 0,
    notMatchedCount: counts.notMatchedCount ?? 0,
    duplicatesCount,
    completeHasMore,
    dncHasMore,
    notMatchedHasMore,
    duplicatesHasMore,
    completelyMatched: completeDocs.slice(0, PG).map(mapCompleteDoc),
    allCompleteEntries: allCompleteRaw
      ? allCompleteRaw.map((d) => ({
          _id: d.companyId,
          Company_Name: d.companyName,
          companySpecificId: d.companySpecificId || "",
          segment: d.segment || "",
          clientCompanyName: d.clientCompanyName || "",
        }))
      : null,
    partiallyMatched: [],
    notMatched: notMatchedRaw.slice(0, PG).map((d) => ({
      inputName: d.inputName || "",
      clientCompanyName: d.clientCompanyName || "",
      companySpecificId: d.companySpecificId || "",
      segment: d.segment || "",
      remark: d.remark || "",
    })),
    duplicates: duplicateRaw.slice(0, PG).map((d) => ({
      inputName: d.inputName || "",
      clientCompanyName: d.clientCompanyName || "",
      companySpecificId: d.companySpecificId || "",
      segment: d.segment || "",
    })),
    dncEntries: dncRaw.slice(0, PG).map((d) => ({
      inputName: d.inputName || "",
      clientCompanyName: d.clientCompanyName || "",
      companySpecificId: d.companySpecificId || "",
      segment: d.segment || "",
    })),
  };
};

/**
 * Normalize a company name for matching:
 * - lowercase, strip punctuation, remove common corporate suffixes,
 *   collapse whitespace.
 */
const normalizeCompanyName = (str) => {
  if (str == null || str === "") return "";
  return String(str)
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()'"""]/g, " ")
    .replace(
      /\b(pvt|ltd|limited|inc|corp|llc|co|private|public|enterprises|enterprise|solutions|services|technologies|technology|india|group|holdings|global|worldwide|international|industries|industry|systems|system|consulting|consultancy)\b/gi,
      ""
    )
    .replace(/\s+/g, " ")
    .trim();
};

/**
 * Lightweight alternative to normalizeCompanyName.
 * Only lowercases and strips punctuation — no stopword removal.
 * Preserves meaningful words like "co-operative", "bank", "india" so that
 * simple substring containment works correctly regardless of case.
 */
const simplifyName = (str) => {
  if (str == null || str === "") return "";
  return String(str)
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()'"""]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

/**
 * Background worker: load DB companies, build inverted index, match in batches.
 * Pushes SSE progress events via matchJobStore.
 */
// Max candidates checked per input — prevents O(n²) for common words like "india/tech"
const MAX_CANDIDATES = 300;
// For large uploads, cap suggestions per partial-match entry at 15.
// Keeps DB storage and browser payload small when processing lakh-scale data.
const LARGE_DATASET_SUGGESTIONS = 15;
const LARGE_DATASET_THRESHOLD = 5_000; // rows — above this use the small cap
// Returns the max suggestions to include per partial-match entry.
const getSuggestionsLimit = (totalNames) => {
  if (totalNames >= LARGE_DATASET_THRESHOLD) return LARGE_DATASET_SUGGESTIONS;
  return Math.min(
    MAX_CANDIDATES,
    Math.max(10, Math.floor(500_000 / totalNames))
  );
};

async function runCompanyMatchJob(jobId, filePath, ext, campaignId, dataType) {
  // Invalidate any stale cached results for this campaign
  invalidateMatchResultCache(campaignId);

  // Stage 1 — parse the uploaded file (inside job so HTTP response is instant)
  updateMatchJob(jobId, "Parsing uploaded file...", 3);
  await yieldControl();

  // companyRows: { name, companySpecificId, segment }[]
  let companyRows = [];
  let invalidRowCount = 0;
  try {
    const pickVal = (row, keys) => {
      for (const k of keys) {
        const v = row[k];
        if (v != null && String(v).trim()) return String(v).trim();
      }
      return "";
    };
    const VALID_STATUSES = ["Matched", "NotMatched", "Duplicate"];
    const parseRow = (row) => {
      // Status is mandatory and must be one of: Matched / NotMatched / Duplicate
      const rawStatus = pickVal(row, ["Status", "status"]);
      const status = VALID_STATUSES.find(
        (s) => s.toLowerCase() === rawStatus.toLowerCase()
      ) || null;
      if (!status) return null;

      const masterDbName = pickVal(row, [
        "MasterDbMatchedCompanyName",
        "MasterDBMatchedCompanyName",
        "Master_Db_Matched_Company_Name",
        "MasterDB Company Name",       // new download format
        "Matched With (Input)",        // new download format (complete entries)
      ]);
      const clientCompanyName = pickVal(row, [
        "ClientCompanyName",
        "Client_Company_Name",
        "clientCompanyName",
        "Client Company Name",         // new download format
      ]);

      // For Matched: at minimum the MasterDB name is required for DB lookup.
      if (status === "Matched" && !masterDbName) return null;
      // For NotMatched / Duplicate: at least one name is required as display name.
      if (status !== "Matched" && !clientCompanyName && !masterDbName) return null;

      const name = masterDbName || clientCompanyName;
      // If clientCompanyName is blank (old format / re-upload of old download),
      // fall back to the input name so the column is never empty.
      const resolvedClientName = clientCompanyName || name;

      return {
        name,
        clientCompanyName: resolvedClientName,
        companySpecificId: pickVal(row, [
          "CompanyUniqueId",
          "Company_Unique_Id",
          "CompanySpecificId",
          "Company_Specific_Id",
          "company_specific_id",
          "companyspecificid",
          "SpecificId",
          "Specific_Id",
          "Company Unique ID",          // new download format
        ]),
        segment: pickVal(row, [
          "Segment",
          "segment",
          "Segment_Name",
          "SegmentName",
          "segment_name",
        ]),
        status,
      };
    };

    const filterAndCount = (parsed) => {
      const valid = [];
      for (const r of parsed) {
        if (r) valid.push(r);
        else invalidRowCount++;
      }
      return valid;
    };

    if (ext.endsWith(".xlsx") || ext.endsWith(".xls")) {
      const workbook = XLSX.readFile(filePath, {
        cellText: false,
        cellDates: false,
        raw: false,
      }); // skip w/h/r fields → ~3-5x less memory for large files
      const sheet = XLSX.utils.sheet_to_json(
        workbook.Sheets[workbook.SheetNames[0]]
      );
      companyRows = filterAndCount(sheet.map(parseRow));
    } else {
      const rows = await csv().fromFile(filePath);
      companyRows = filterAndCount(rows.map(parseRow));
    }
  } finally {
    try {
      fs.unlinkSync(filePath);
    } catch {
      /* already gone */
    }
  }

  if (!companyRows.length) {
    failMatchJob(jobId, "No valid company names found in the file");
    return;
  }

  const MAX_UPLOAD_ROWS = 20_000;
  if (companyRows.length > MAX_UPLOAD_ROWS) {
    failMatchJob(
      jobId,
      `Upload limit exceeded: your file has ${companyRows.length.toLocaleString()} rows. Maximum allowed is ${MAX_UPLOAD_ROWS.toLocaleString()} rows per upload. Split into multiple batches.`
    );
    return;
  }

  // Split by user-declared status
  const matchedToProcess   = companyRows.filter((r) => r.status === "Matched");
  const userNotMatchedRows = companyRows.filter((r) => r.status === "NotMatched");
  const duplicateRows      = companyRows.filter((r) => r.status === "Duplicate");

  // Flat names array (for ClientCompanyList + progress messages — only matched rows)
  const companyNames = matchedToProcess.map((r) => r.name);

  updateMatchJob(
    jobId,
    `Parsed ${companyRows.length.toLocaleString()} companies (${matchedToProcess.length} to match, ${userNotMatchedRows.length} declared not-matched, ${duplicateRows.length} duplicates). Scanning database...`,
    8
  );
  await yieldControl();

  // Stage 2 — load DB index (shared cache, rebuilt every 30 min)
  const dbIndex = await getOrBuildDbIndex();

  updateMatchJob(
    jobId,
    `Index ready. Matching ${matchedToProcess.length.toLocaleString()} companies...`,
    20
  );
  await yieldControl();

  // Stage 3 — stream-persist user-declared rows + match "Matched" rows in batches.
  const uploadSession = new Date().toISOString();
  const BATCH_SIZE = 500;
  const completeMap = new Map();
  let notMatchedCount = 0;
  let duplicatesCount = 0;
  const NM_STREAM_SIZE = 2_000;
  const DUP_STREAM_SIZE = 2_000;
  let nmBuffer = [];
  let dupBuffer = [];

  const flushNmBuffer = async () => {
    if (!nmBuffer.length) return;
    const base = { campaignId, dataType: "Client", uploadSession };
    const docs = nmBuffer.map((e) => ({
      ...base,
      matchType: "notMatched",
      inputName: e.inputName || "",
      clientCompanyName: e.clientCompanyName || "",
      companySpecificId: e.companySpecificId || "",
      segment: e.segment || "",
      remark: e.remark || "",
    }));
    await ClientMatchEntry.insertMany(docs, { ordered: false });
    nmBuffer = [];
  };

  const flushDupBuffer = async () => {
    if (!dupBuffer.length) return;
    const base = { campaignId, dataType: "Client", uploadSession };
    const docs = dupBuffer.map((e) => ({
      ...base,
      matchType: "duplicate",
      inputName: e.name || e.clientCompanyName || "",
      clientCompanyName: e.clientCompanyName || "",
      companySpecificId: e.companySpecificId || "",
      segment: e.segment || "",
    }));
    await ClientMatchEntry.insertMany(docs, { ordered: false });
    dupBuffer = [];
  };

  // Persist user-declared NotMatched rows directly (no DB matching)
  for (const r of userNotMatchedRows) {
    nmBuffer.push({
      inputName: r.name || r.clientCompanyName || "",
      clientCompanyName: r.clientCompanyName || "",
      companySpecificId: r.companySpecificId || "",
      segment: r.segment || "",
      remark: "Not Matched",
    });
    notMatchedCount++;
    if (nmBuffer.length >= NM_STREAM_SIZE) await flushNmBuffer();
  }

  // Persist user-declared Duplicate rows directly (no DB matching)
  for (const r of duplicateRows) {
    dupBuffer.push(r);
    duplicatesCount++;
    if (dupBuffer.length >= DUP_STREAM_SIZE) await flushDupBuffer();
  }
  await flushNmBuffer();
  await flushDupBuffer();

  // Match only Status=Matched rows through the 6-step pipeline
  const totalBatches = Math.ceil(matchedToProcess.length / BATCH_SIZE);
  for (let b = 0; b < totalBatches; b++) {
    const batch = matchedToProcess.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
    const done = Math.min((b + 1) * BATCH_SIZE, matchedToProcess.length);
    updateMatchJob(
      jobId,
      `Matching companies... ${done.toLocaleString()} / ${matchedToProcess.length.toLocaleString()}`,
      20 + Math.round((b / totalBatches) * 73)
    );
    await yieldControl();

    const { completelyMatched: bc, notMatched: bn, inBatchDuplicates: bd } = matchBatch(batch, dbIndex, getSuggestionsLimit, MAX_CANDIDATES);

    for (const entry of bc) {
      if (completeMap.has(String(entry._id))) {
        // Cross-batch duplicate — same DB company already matched in a previous batch
        dupBuffer.push(entry);
        duplicatesCount++;
        if (dupBuffer.length >= DUP_STREAM_SIZE) await flushDupBuffer();
      } else {
        completeMap.set(String(entry._id), entry);
      }
    }

    // Within-batch duplicates — same DB company matched by multiple rows in this batch
    for (const entry of bd) {
      dupBuffer.push(entry);
      duplicatesCount++;
      if (dupBuffer.length >= DUP_STREAM_SIZE) await flushDupBuffer();
    }

    // Match failures — stream-persist with remark
    for (const entry of bn) {
      nmBuffer.push({ ...entry, remark: "Not matched with any company in MasterDB" });
      notMatchedCount++;
      if (nmBuffer.length >= NM_STREAM_SIZE) await flushNmBuffer();
    }
  }

  // Flush remaining notMatched + invalid rows
  for (let i = 0; i < invalidRowCount; i++) {
    nmBuffer.push({ inputName: "(Invalid Row)", clientCompanyName: "", companySpecificId: "", segment: "", remark: "Invalid row — skipped" });
    notMatchedCount++;
    if (nmBuffer.length >= NM_STREAM_SIZE) await flushNmBuffer();
  }
  await flushNmBuffer();
  await flushDupBuffer(); // flush any remaining dedup duplicates from the matching loop

  const allMatched = [...completeMap.values()];

  // DNC split: check matched companies against campaign brand's DNC list
  const campForDnc = await Campaign.findById(campaignId).select("brandName").lean().catch(() => null);
  const dncIdsForJob = campForDnc?.brandName
    ? await getDncCompanyIdsForBrand(campForDnc.brandName).catch(() => [])
    : [];
  const dncIdSetForJob = new Set(dncIdsForJob.map(String));

  const dncMatchedEntries = dncIdSetForJob.size > 0
    ? allMatched.filter((e) => dncIdSetForJob.has(String(e._id)))
    : [];
  const completelyMatched = dncIdSetForJob.size > 0
    ? allMatched.filter((e) => !dncIdSetForJob.has(String(e._id)))
    : allMatched;

  // Stage 4 — save company names list for ClientCompanyList (for re-match on cache miss)
  updateMatchJob(jobId, "Saving results...", 93);
  await yieldControl();

  const SAVE_CHUNK = 10_000;
  const nameChunks = [];
  for (let i = 0; i < companyNames.length; i += SAVE_CHUNK) {
    nameChunks.push({
      campaignId,
      dataType,
      companyNames: companyNames.slice(i, i + SAVE_CHUNK),
    });
  }
  try {
    await ClientCompanyList.deleteMany({ campaignId, dataType });
    await ClientCompanyList.insertMany(nameChunks, { ordered: false });
  } catch (listErr) {
    console.warn("[runCompanyMatchJob] ClientCompanyList persist failed:", listErr.message);
  }

  const counts = {
    completeCount: completelyMatched.length,
    dncCount: dncMatchedEntries.length,
    partialCount: 0,
    notMatchedCount,
    duplicatesCount,
  };
  const tooLarge = isResultTooLarge(counts);

  if (!tooLarge) {
    setCachedMatchResult(campaignId, {
      completelyMatched,
      partiallyMatched: [],
      notMatched: [], // already in DB; served via getClientMatchEntries
      duplicates: [],
      dncEntries: dncMatchedEntries.map((e) => ({
        inputName: e.clientCompanyName || "",
        clientCompanyName: e.clientCompanyName || "",
        companySpecificId: e.companySpecificId || "",
        segment: e.segment || "",
      })),
      uploadSession,
      completeCount: counts.completeCount,
      dncCount: counts.dncCount,
      notMatchedCount: counts.notMatchedCount,
      duplicatesCount: counts.duplicatesCount,
      dncHasMore: counts.dncCount > 0,
      notMatchedHasMore: counts.notMatchedCount > 0,
      duplicatesHasMore: counts.duplicatesCount > 0,
    });
  }

  // Persist complete + DNC + meta to DB (notMatched already persisted above)
  updateMatchJob(jobId, "Saving to database...", 97);
  try {
    await persistToEntryCollection(campaignId, {
      completelyMatched,
      partiallyMatched: [],
      notMatched: [],
      duplicates: [],
      dncMatched: dncMatchedEntries,
      uploadSession,
      counts,
    });
  } catch (persistErr) {
    console.warn("[runCompanyMatchJob] DB persist failed:", persistErr.message);
  }

  if (tooLarge) {
    setCachedMatchResult(campaignId, {
      tooLarge: true,
      uploadSession,
      completelyMatchedCount: counts.completeCount,
      partiallyMatchedCount: 0,
      notMatchedCount: counts.notMatchedCount,
      duplicatesCount: 0,
      dncCount: counts.dncCount,
      uploadHistory: [],
    });
  }

  // Send only a signal — NOT the full result data.
  // Large arrays (3 lakh notMatched entries) would exceed SSE buffer limits.
  // The frontend re-fetches via getClientMatchData which hits the cache above.
  completeMatchJob(jobId);
}

// ── Controller: start match job ───────────────────────────────────────────────

//for client suggestion apis
const companiesMatchedDataWithExcel = asyncHandler(async (req, res, next) => {
  try {
    if (!req.file) {
      return sendError(next, "Please upload an Excel or CSV file", 400);
    }
    const { campaignId, dataType } = req.body;
    const filePath = req.file.path;
    const ext = (req.file.originalname || filePath).toLowerCase();

    if (
      !ext.endsWith(".xlsx") &&
      !ext.endsWith(".xls") &&
      !ext.endsWith(".csv")
    ) {
      fs.unlinkSync(filePath);
      return sendError(
        next,
        "Unsupported file format. Upload .csv or .xlsx",
        400
      );
    }

    // Respond immediately — file parsing + matching runs in background
    // (parsing 5 lakh rows can take 30-60s; we must not block the HTTP response)
    const jobId = createMatchJob();
    res.status(202).json({
      success: true,
      message: "Matching started",
      data: { jobId },
    });

    // Fire-and-forget
    runCompanyMatchJob(jobId, filePath, ext, campaignId, dataType).catch(
      (err) => {
        console.error("[matchJob] Background error:", err.message);
        failMatchJob(jobId, err.message || "Matching failed");
      }
    );
  } catch (err) {
    console.error("Error in companiesMatchedDataWithExcel:", err);
    return sendError(next, err.message || "Failed to match companies", 500);
  }
});

// ── Controller: SSE stream for job progress ───────────────────────────────────

const getMatchJobStatus = (req, res) => {
  const { jobId } = req.params;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // disable nginx buffering
  res.flushHeaders();

  const send = (event) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      // client already disconnected
    }
  };

  const listener = (event) => {
    send(event);
    if (event.type === "complete" || event.type === "error") {
      unsubscribeMatchJob(jobId, listener);
      res.end();
    }
  };

  const found = subscribeMatchJob(jobId, listener);
  if (!found) {
    send({ type: "error", error: "Job not found or expired" });
    res.end();
    return;
  }

  // Clean up if client disconnects early
  req.on("close", () => {
    unsubscribeMatchJob(jobId, listener);
  });
};

//filter for client calling data
const clientCallingDataFilter = asyncHandler(async (req, res, next) => {
  try {
    const {
      campaignId,
      filters = [],
      exclusions = [],
      datatype = "Client",
      companyIds = [],
      companyMetaMap = {},
      filterId, // optional — if provided, update existing record instead of creating a new one
    } = req.body;

    if (!campaignId) {
      return sendError(next, "Campaign ID is required", 400);
    }
    if (!datatype) {
      return sendError(next, "Data Type is required", 400);
    }

    // Split filters into pre-lookup (contact fields + Company_ID) and post-lookup (company fields)
    const preLookup  = buildPreLookupMatch(filters, exclusions, companyIds);
    const postLookup = buildPostLookupMatch(filters, exclusions);

    // DNC exclusion: exclude companies on the brand's DNC list
    const campaignDoc = await Campaign.findById(campaignId).select("brandName").lean();
    const dncIds      = await getDncCompanyIdsForBrand(campaignDoc?.brandName);
    if (dncIds.length > 0) {
      // preLookup may already have Company_ID: { $in: [...] } from companyIds — combine safely
      if (preLookup.Company_ID) {
        preLookup.$and = (preLookup.$and || []).concat({ Company_ID: { $nin: dncIds } });
      } else {
        preLookup.Company_ID = { $nin: dncIds };
      }
    }

    req.setTimeout(300000);

    const statsPipeline = [
      // Pre-lookup: filters contact-only fields + Company_ID before the expensive join
      { $match: preLookup },
      {
        $lookup: {
          from: "companies",
          localField: "Company_ID",
          foreignField: "_id",
          as: "company_info",
        },
      },
      {
        $unwind: {
          path: "$company_info",
          preserveNullAndEmptyArrays: true,
        },
      },
      // Post-lookup: filters on joined company fields (Industry, Employees_Range, etc.)
      ...(Object.keys(postLookup).length > 0 ? [{ $match: postLookup }] : []),
      { $group: { _id: null, totalContacts: { $sum: 1 } } },
    ];

    // Shared sub-pipeline used for both uniqueCompanies and companyBreakdown
    const postFilterPipeline = [
      { $match: preLookup },
      {
        $lookup: {
          from: "companies",
          localField: "Company_ID",
          foreignField: "_id",
          as: "company_info",
        },
      },
      {
        $unwind: {
          path: "$company_info",
          preserveNullAndEmptyArrays: true,
        },
      },
      ...(Object.keys(postLookup).length > 0 ? [{ $match: postLookup }] : []),
    ];

    // Parallel queries: total contacts, unique companies, per-company contact count
    const [statsResult, uniqueCompaniesCount, companyBreakdownRaw] = await Promise.all([
      Contact.aggregate(statsPipeline, { allowDiskUse: true }),
      Contact.aggregate(
        [...postFilterPipeline, { $group: { _id: "$Company_ID" } }, { $count: "uniqueCompanies" }],
        { allowDiskUse: true }
      ),
      Contact.aggregate(
        [...postFilterPipeline, { $group: { _id: "$Company_ID", contactCount: { $sum: 1 } } }],
        { allowDiskUse: true }
      ),
    ]);

    const stats = statsResult[0] || { totalContacts: 0 };
    const uniqueCompanies = uniqueCompaniesCount[0]?.uniqueCompanies || 0;

    // All per-company contact counts from the filter pipeline (for the live API response)
    const companyBreakdown = companyBreakdownRaw.map((r) => ({
      companyId: String(r._id),
      contactCount: r.contactCount,
    }));

    const formattedStats = {
      totalContacts: stats.totalContacts,
      uniqueCompanies,
    };

    const filteredData = {
      contactCount: stats.totalContacts,
      summary: formattedStats,
      companyBreakdown,
      contacts: [],
    };

    // DB copy: only store breakdown for the uploaded client's matched companies.
    // Capped to companyIds (≤ 20k after upload limit) → at most ~1 MB → safe from MongoDB's 16 MB limit.
    // filteredData is a Schema.Types.Object field so nested keys are saved freely by Mongoose.
    const relevantIds = new Set(companyIds.map(String));
    const storedBreakdown = companyBreakdown.filter((e) => relevantIds.has(e.companyId));
    const filteredDataForDB = {
      contactCount: stats.totalContacts,
      summary: formattedStats,
      companyBreakdown: storedBreakdown,
      contacts: [],
    };

    // Resolve company names for the IDs used in this filter
    let companyNamesUsed = [];
    if (companyIds.length > 0) {
      const companiesUsed = await Company.find(
        {
          _id: { $in: companyIds.map((id) => new mongoose.Types.ObjectId(id)) },
        },
        { Company_Name: 1 }
      ).lean();
      companyNamesUsed = companiesUsed
        .map((c) => c.Company_Name)
        .filter(Boolean);
    }

    // Fetch the active upload session — stored once per upload, tiny string (~30 chars).
    // We persist uploadSession + clientCompaniesWithData instead of the full companyMetaMap
    // to avoid hitting MongoDB's 16 MB document limit on large (50k-company) uploads.
    const latestMetaDoc = await ClientMatchEntry.findOne({
      campaignId, dataType: "Client", matchType: "meta",
    }).sort({ uploadSession: -1 }).select("uploadSession").lean();
    const currentUploadSession = latestMetaDoc?.uploadSession || null;

    // Compute clientCompaniesWithData from the in-memory map when available (0 extra queries).
    // Falls back to a ClientMatchEntry lookup on page-refresh + edit flows where the frontend
    // sends an empty companyMetaMap (the map is not stored in DB any more).
    let clientCompaniesWithData = 0;
    if (companyMetaMap && Object.keys(companyMetaMap).length > 0) {
      const nameSet = new Set();
      for (const { companyId } of storedBreakdown) {
        const meta = companyMetaMap[companyId];
        if (meta?.clientCompanyName) nameSet.add(meta.clientCompanyName);
      }
      clientCompaniesWithData = nameSet.size;
    } else if (currentUploadSession && companyIds.length > 0) {
      const matchedEntries = await ClientMatchEntry.find({
        campaignId, dataType: "Client", matchType: "complete",
        uploadSession: currentUploadSession,
        companyId: { $in: companyIds.map((id) => new mongoose.Types.ObjectId(id)) },
      }).select("clientCompanyName").lean();
      const nameSet = new Set(matchedEntries.map((e) => e.clientCompanyName).filter(Boolean));
      clientCompaniesWithData = nameSet.size;
    }

    let campaignFilter;
    let revisionNo;
    let listName;

    // If filterId is supplied, UPDATE the existing record so we never accumulate
    // stale filter revisions and the assignment always uses exactly this filter.
    if (filterId) {
      campaignFilter = await CampaignFilter.findByIdAndUpdate(
        filterId,
        {
          filters,
          exclusions,
          filteredData: filteredDataForDB,
          status: "Pending",
          "misc.companyIdsUsed": companyIds,
          "misc.companyNamesUsed": companyNamesUsed,
          "misc.uploadSession": currentUploadSession,
          "misc.clientCompaniesWithData": clientCompaniesWithData,
        },
        { new: true }
      );
      // Fallback: filterId was invalid/deleted — create a fresh one
      if (!campaignFilter) filterId = null;
    }

    if (!filterId) {
      const lastFilter = await CampaignFilter.findOne({ campaignId }).sort({
        revisionNo: -1,
      });
      revisionNo = lastFilter ? lastFilter.revisionNo + 1 : 1;
      listName = `List${revisionNo}`;
      campaignFilter = await CampaignFilter.create({
        campaignId,
        filters,
        exclusions,
        revisionNo,
        filteredData: filteredDataForDB,
        dataType: datatype,
        status: "Pending",
        misc: { companyIdsUsed: companyIds, companyNamesUsed, uploadSession: currentUploadSession, clientCompaniesWithData },
      });
    }

    revisionNo = campaignFilter.revisionNo;
    listName = campaignFilter.listName;

    return sendResponse(
      res,
      200,
      "Campaign Industry vs Job_Seniority stats generated successfully",
      {
        filteredData,
        campaignFilterId: campaignFilter._id,
        revisionNo,
        listName,
      }
    );
  } catch (err) {
    console.error("Campaign filter error:", err);
    return sendError(
      next,
      err.message || "Failed to create campaign filter",
      500
    );
  }
});

//assign  calling data filtration(kestone masterdatabase)
const assignCallingDataToCampaign = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId, uploadedBy, dataSourceType } = req.body;
    if (!campaignId || !uploadedBy) {
      return sendError(next, "Required fields missing", 400);
    }

    const lastFilter = await CampaignFilter.findOne({ campaignId })
      .sort({ revisionNo: -1, createdAt: -1 })
      .lean();
    if (!lastFilter) {
      return sendError(next, "No campaign filter found for this campaign", 404);
    }

    const campaign = await Campaign.findById(campaignId).lean();
    if (!campaign) return sendError(next, "Campaign not found", 404);

    const batchNumber = (campaign.filterBatches?.length || 0) + 1;
    const batchLabel = `Batch-${batchNumber}`;

    const preLookup = buildPreLookupMatch(
      lastFilter.filters || [],
      lastFilter.exclusions || []
    );
    const postLookup = buildPostLookupMatch(
      lastFilter.filters || [],
      lastFilter.exclusions || []
    );

    // DNC exclusion
    const dncIds = await getDncCompanyIdsForBrand(campaign?.brandName);
    if (dncIds.length > 0) {
      if (preLookup.Company_ID) {
        preLookup.$and = (preLookup.$and || []).concat({ Company_ID: { $nin: dncIds } });
      } else {
        preLookup.Company_ID = { $nin: dncIds };
      }
    }

    const pipeline = buildAssignPipeline(preLookup, postLookup);

    const { totalProcessed, insertedCount, duplicateCount } =
      await streamInsertContacts(pipeline, {
        campaignId,
        uploadedBy,
        batchLabel,
        dataSourceType: dataSourceType || "Kestone",
        source: "MasterDB",
      });

    if (totalProcessed === 0) {
      return sendError(next, "No contacts found for this filter", 404);
    }

    if (insertedCount === 0) {
      return sendResponse(
        res,
        200,
        "All contacts already exist in this campaign. No new data added.",
        {
          contacts: totalProcessed,
          campaignId,
          insertedCount: 0,
          duplicateCount,
          uniqueCount: 0,
          batchNumber,
          batchLabel,
        }
      );
    }

    await Campaign.findByIdAndUpdate(
      { _id: campaignId },
      {
        isCallingDataAssigned: true,
        $push: {
          filterBatches: {
            filterBatchId: new mongoose.Types.ObjectId(lastFilter._id),
          },
        },
      },
      { new: true }
    );

    return sendResponse(res, 200, "Calling data processed successfully", {
      contacts: totalProcessed,
      campaignId,
      insertedCount,
      duplicateCount,
      uniqueCount: insertedCount,
      batchNumber,
      batchLabel,
      message:
        duplicateCount > 0
          ? `${duplicateCount} duplicate contacts skipped. ${insertedCount} new contacts added.`
          : "All new contacts inserted successfully.",
    });
  } catch (err) {
    console.error("Error assigning calling data to campaign:", err);
    return sendError(
      next,
      err.message || "Failed to assign calling data to campaign",
      500
    );
  }
});

//assign  calling data filtration(Client masterdatabase)
const assignCallingDataToCampaignClientSuggested = asyncHandler(
  async (req, res, next) => {
    try {
      const {
        campaignId,
        uploadedBy,
        dataSourceType = "Client",
        filterId,
      } = req.body;
      if (!campaignId || !uploadedBy) {
        return sendError(next, "Required fields missing", 400);
      }

      // Use the exact filter that was shown to the user (filterId) when available.
      // Fallback to latest by revisionNo for backward compatibility.
      const lastFilter = filterId
        ? await CampaignFilter.findById(filterId).lean()
        : await CampaignFilter.findOne({ campaignId, dataType: "Client" })
            .sort({ revisionNo: -1, createdAt: -1 })
            .lean();
      if (!lastFilter) {
        return sendError(next, "No client filter found for this campaign", 404);
      }

      const campaign = await Campaign.findById(campaignId).lean();
      if (!campaign) return sendError(next, "Campaign not found", 404);

      const batchNumber = (campaign.filterBatches?.length || 0) + 1;
      const batchLabel = `Batch-${batchNumber}`;

      const companyIds = lastFilter.misc?.companyIdsUsed || [];
      const companyMetaMap = lastFilter.misc?.companyMetaMap || {};
      const preLookup = buildPreLookupMatch(
        lastFilter.filters || [],
        lastFilter.exclusions || [],
        companyIds
      );
      const postLookup = buildPostLookupMatch(
        lastFilter.filters || [],
        lastFilter.exclusions || []
      );

      // DNC exclusion
      const dncIds = await getDncCompanyIdsForBrand(campaign?.brandName);
      if (dncIds.length > 0) {
        if (preLookup.Company_ID) {
          preLookup.$and = (preLookup.$and || []).concat({ Company_ID: { $nin: dncIds } });
        } else {
          preLookup.Company_ID = { $nin: dncIds };
        }
      }

      const pipeline = buildAssignPipeline(preLookup, postLookup);

      const { totalProcessed, insertedCount, duplicateCount } =
        await streamInsertContacts(pipeline, {
          campaignId,
          uploadedBy,
          batchLabel,
          dataSourceType,
          source: "ClientSuggested",
          companyMetaMap,
        });

      if (totalProcessed === 0) {
        return sendError(next, "No contacts found for this filter", 404);
      }

      if (insertedCount === 0) {
        return sendResponse(
          res,
          200,
          "All contacts already exist in this campaign. No new data added.",
          {
            contacts: totalProcessed,
            campaignId,
            insertedCount: 0,
            duplicateCount,
            uniqueCount: 0,
            batchNumber,
            batchLabel,
          }
        );
      }

      await Campaign.findByIdAndUpdate(
        { _id: campaignId },
        {
          isCallingDataAssigned: true,
          $push: {
            filterBatches: {
              filterBatchId: new mongoose.Types.ObjectId(lastFilter._id),
            },
          },
        },
        { new: true }
      );

      return sendResponse(
        res,
        200,
        "Client-suggested calling data processed successfully",
        {
          contacts: totalProcessed,
          campaignId,
          insertedCount,
          duplicateCount,
          uniqueCount: insertedCount,
          batchNumber,
          batchLabel,
          message:
            duplicateCount > 0
              ? `${duplicateCount} duplicate contacts skipped. ${insertedCount} new contacts added.`
              : "All new contacts inserted successfully.",
        }
      );
    } catch (err) {
      return sendError(
        next,
        err.message || "Failed to assign client-suggested calling data",
        500
      );
    }
  }
);
//assign calling data for both filter (client + kestone)
const assignCallingDataToCampaignBoth = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId, uploadedBy } = req.body;
    if (!campaignId || !uploadedBy) {
      return sendError(next, "Campaign Id / UploadedBy missing", 400);
    }

    const bothFilter = await CampaignFilter.findOne({
      campaignId,
      dataType: "Both",
    }).lean();
    if (!bothFilter)
      return sendError(next, "Both filter not found for this campaign", 404);

    const kestoneFilter = await CampaignFilter.findOne({
      campaignId,
      dataType: "Kestone",
    })
      .sort({ revisionNo: -1, createdAt: -1 })
      .lean();
    if (!kestoneFilter)
      return sendError(next, "No Kestone filter found for this campaign", 404);

    const campaign = await Campaign.findById(campaignId).lean();
    if (!campaign) return sendError(next, "Campaign not found", 404);

    const batchNumber = (campaign.filterBatches?.length || 0) + 1;
    const batchLabel = `Batch-${batchNumber}`;

    // ── Extract client filters from bothFilter ──
    const clientFilters = bothFilter.filterSources
      ? bothFilter.filters
          .map((f) => {
            const src = bothFilter.filterSources.find(
              (s) => s.field === f.field
            );
            if (!src) return null;
            const vals = src.sources
              .filter((s) => s.source === "Client")
              .map((s) => s.value);
            return vals.length ? { field: f.field, value: vals } : null;
          })
          .filter(Boolean)
      : bothFilter.filters;

    // ── DNC exclusion (shared for both Kestone and Client pipelines) ──
    const dncIds = await getDncCompanyIdsForBrand(campaign?.brandName);
    const applyDnc = (preLookup) => {
      if (dncIds.length === 0) return preLookup;
      if (preLookup.Company_ID) {
        preLookup.$and = (preLookup.$and || []).concat({ Company_ID: { $nin: dncIds } });
      } else {
        preLookup.Company_ID = { $nin: dncIds };
      }
      return preLookup;
    };

    // ── Build pipelines ──
    const kestonePipeline = buildAssignPipeline(
      applyDnc(buildPreLookupMatch(kestoneFilter.filters || [], kestoneFilter.exclusions || [])),
      buildPostLookupMatch(kestoneFilter.filters || [], kestoneFilter.exclusions || [])
    );
    const clientPipeline = buildAssignPipeline(
      applyDnc(buildPreLookupMatch(clientFilters, [])),
      buildPostLookupMatch(clientFilters, [])
    );

    // ── Client contacts inserted first → they take precedence over Kestone ──
    // When Kestone streams, per-chunk dedup will skip contacts already inserted by Client.
    const clientResult = await streamInsertContacts(clientPipeline, {
      campaignId,
      uploadedBy,
      batchLabel,
      dataSourceType: "Client",
      source: "Both",
    });

    const kestoneResult = await streamInsertContacts(kestonePipeline, {
      campaignId,
      uploadedBy,
      batchLabel,
      dataSourceType: "Kestone",
      source: "Both",
    });

    const totalProcessed =
      clientResult.totalProcessed + kestoneResult.totalProcessed;
    const insertedCount =
      clientResult.insertedCount + kestoneResult.insertedCount;
    const duplicateCount =
      clientResult.duplicateCount + kestoneResult.duplicateCount;

    if (totalProcessed === 0) {
      return sendError(next, "No contacts found for Both filter", 404);
    }

    if (insertedCount === 0) {
      return sendResponse(
        res,
        200,
        "All contacts already exist. No new data added.",
        {
          campaignId,
          insertedCount: 0,
          duplicateCount,
          uniqueCount: 0,
          batchNumber,
          batchLabel,
        }
      );
    }

    await Campaign.findByIdAndUpdate(
      { _id: campaignId },
      {
        isCallingDataAssigned: true,
        $push: {
          filterBatches: {
            filterBatchId: new mongoose.Types.ObjectId(bothFilter._id),
          },
        },
      }
    );

    return sendResponse(
      res,
      200,
      "Both-filter calling data processed successfully",
      {
        campaignId,
        insertedCount,
        duplicateCount,
        uniqueCount: insertedCount,
        batchNumber,
        batchLabel,
        message:
          duplicateCount > 0
            ? `${duplicateCount} duplicate contacts skipped. ${insertedCount} new contacts added.`
            : "All new contacts inserted successfully.",
      }
    );
  } catch (err) {
    return sendError(
      next,
      err.message || "Failed to assign calling data with Both filter",
      500
    );
  }
});

// ── Helper: compute cross-tab snapshot using cf.misc.preferredFormat ──────────
const computeCrossTabSnapshot = async (cf) => {
  const rowFieldKey = cf.misc?.preferredFormat?.rowField || "Industry";
  const colFieldKey = cf.misc?.preferredFormat?.colField || "Job_Seniority";

  const rowDef = CROSS_TAB_FIELD_MAP[rowFieldKey];
  const colKeys = colFieldKey.split("+").map((f) => f.trim());
  const colDefs = colKeys.map((k) => CROSS_TAB_FIELD_MAP[k]);

  // Fall back to default if saved preference has invalid keys
  const effectiveRowDef = rowDef || CROSS_TAB_FIELD_MAP["Industry"];
  const effectiveColDefs = colDefs.every(Boolean) ? colDefs : [CROSS_TAB_FIELD_MAP["Job_Seniority"]];
  const effectiveRowField = rowDef ? rowFieldKey : "Industry";
  const effectiveColField = colDefs.every(Boolean) ? colFieldKey : "Job_Seniority";

  const preLookup = buildPreLookupMatch(cf.filters || [], cf.exclusions || [], cf.misc?.companyIdsUsed || []);
  const postLookup = buildPostLookupMatch(cf.filters || [], cf.exclusions || []);

  const needsLookup = effectiveRowDef.needsLookup || effectiveColDefs.some((d) => d.needsLookup);
  const lookupStages = needsLookup
    ? [
        { $lookup: { from: "companies", localField: "Company_ID", foreignField: "_id", as: "company_info" } },
        { $unwind: { path: "$company_info", preserveNullAndEmptyArrays: true } },
        ...(Object.keys(postLookup).length ? [{ $match: postLookup }] : []),
      ]
    : [];

  if (effectiveColDefs.length > 1) {
    // ── Nested ──────────────────────────────────────────────────────────────
    const outerDef = effectiveColDefs[0];
    const innerDef = effectiveColDefs[1];
    const allowedMatch = buildAllowedValuesMatch([
      { def: effectiveRowDef, alias: "_rowVal" },
      { def: outerDef, alias: "_outerVal" },
      { def: innerDef, alias: "_innerVal" },
    ]);
    const pipeline = [
      { $match: preLookup },
      ...lookupStages,
      { $addFields: { _rowVal: toStrExpr(effectiveRowDef.expr), _outerVal: toStrExpr(outerDef.expr), _innerVal: toStrExpr(innerDef.expr) } },
      ...(allowedMatch ? [{ $match: allowedMatch }] : []),
      { $group: { _id: { row: "$_rowVal", outer: "$_outerVal", inner: "$_innerVal" }, count: { $sum: 1 } } },
      { $group: { _id: null, data: { $push: { row: "$_id.row", outer: "$_id.outer", inner: "$_id.inner", count: "$count" } }, totalContacts: { $sum: "$count" } } },
    ];
    const result = (await Contact.aggregate(pipeline, { allowDiskUse: true }))[0] || { data: [], totalContacts: 0 };
    const { data, totalContacts } = result;
    const rows = [...new Set(data.map((d) => d.row))].sort();
    const outerCols = [...new Set(data.map((d) => d.outer))].sort();
    const innerCols = [...new Set(data.map((d) => d.inner))].sort();
    const crossTab = {};
    const rowTotals = {};
    const outerTotals = {};
    const outerInnerTotals = {};
    rows.forEach((r) => { crossTab[r] = {}; rowTotals[r] = 0; outerCols.forEach((o) => { crossTab[r][o] = {}; innerCols.forEach((i) => { crossTab[r][o][i] = 0; }); }); });
    outerCols.forEach((o) => { outerTotals[o] = 0; outerInnerTotals[o] = {}; innerCols.forEach((i) => { outerInnerTotals[o][i] = 0; }); });
    data.forEach(({ row, outer, inner, count }) => {
      if (crossTab[row]?.[outer]) crossTab[row][outer][inner] = count;
      rowTotals[row] = (rowTotals[row] || 0) + count;
      outerTotals[outer] = (outerTotals[outer] || 0) + count;
      if (outerInnerTotals[outer]) outerInnerTotals[outer][inner] = (outerInnerTotals[outer][inner] || 0) + count;
    });
    return { nested: true, rows, outerCols, innerCols, crossTab, rowTotals, outerTotals, outerInnerTotals, totalContacts, rowField: effectiveRowField, colField: effectiveColField };
  }

  // ── Flat ────────────────────────────────────────────────────────────────────
  const allowedMatch = buildAllowedValuesMatch([
    { def: effectiveRowDef, alias: "_rowVal" },
    { def: effectiveColDefs[0], alias: "_colVal" },
  ]);
  const pipeline = [
    { $match: preLookup },
    ...lookupStages,
    { $addFields: { _rowVal: toStrExpr(effectiveRowDef.expr), _colVal: toStrExpr(effectiveColDefs[0].expr) } },
    ...(allowedMatch ? [{ $match: allowedMatch }] : []),
    { $group: { _id: { row: "$_rowVal", col: "$_colVal" }, count: { $sum: 1 } } },
    { $group: { _id: null, data: { $push: { row: "$_id.row", col: "$_id.col", count: "$count" } }, totalContacts: { $sum: "$count" } } },
  ];
  const result = (await Contact.aggregate(pipeline, { allowDiskUse: true }))[0] || { data: [], totalContacts: 0 };
  const { data, totalContacts } = result;
  const rows = [...new Set(data.map((d) => d.row))].sort();
  const cols = [...new Set(data.map((d) => d.col))].sort();
  const crossTab = {};
  const rowTotals = {};
  const colTotals = {};
  rows.forEach((r) => { crossTab[r] = {}; rowTotals[r] = 0; cols.forEach((c) => { crossTab[r][c] = 0; }); });
  cols.forEach((c) => { colTotals[c] = 0; });
  data.forEach(({ row, col, count }) => { crossTab[row][col] = count; rowTotals[row] = (rowTotals[row] || 0) + count; colTotals[col] = (colTotals[col] || 0) + count; });
  return { nested: false, rows, cols, crossTab, rowTotals, colTotals, totalContacts, rowField: effectiveRowField, colField: effectiveColField };
};

//sharable magic link
const generateMagicLink = asyncHandler(async (req, res, next) => {
  try {
    const { campaignFilterId, revisionNo, createdBy, allowedDevices } =
      req.body;

    if (!campaignFilterId) {
      return sendError(next, "Campaign Filter ID is required", 400);
    }

    // Always recompute cross-tab snapshot using the filter's preferred format
    let crossTabSnapshot = null;
    try {
      const cf = await CampaignFilter.findById(campaignFilterId)
        .select("filters exclusions misc")
        .lean();
      if (cf) {
        crossTabSnapshot = await computeCrossTabSnapshot(cf);
      }
    } catch (e) {
      console.error("[generateMagicLink CrossTab]", e.message);
    }

    // If a link already exists for this filter, refresh it and return it
    const existingLink = await SharedFilter.findOne({
      campaignFilterId,
      isActive: true,
    });

    if (existingLink) {
      // Reset device list and refresh expiry so the creator can always access their own link
      existingLink.accessDevices = [];
      existingLink.expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      if (crossTabSnapshot) {
        existingLink.misc = { ...(existingLink.misc || {}), crossTabSnapshot };
        existingLink.markModified("misc");
      }
      await existingLink.save();
      const magicLink = `${
        process.env.FRONTEND_URL || req.get("origin")
      }/shared-stats/${existingLink.filterId}`;
      return sendResponse(res, 200, "Magic link refreshed", {
        magicLink,
        filterId: existingLink.filterId,
        expiresAt: existingLink.expiresAt,
        isExisting: true,
      });
    }

    const filterId =
      new mongoose.Types.ObjectId().toString() + Date.now().toString(36);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    // ===== CREATE RECORD =====
    await SharedFilter.create({
      filterId,
      campaignFilterId,
      revisionNo,
      createdBy,
      expiresAt,
      allowedDevices: allowedDevices || 3,
      accessDevices: [],
      isActive: true,
      misc: crossTabSnapshot ? { crossTabSnapshot } : undefined,
    });

    const magicLink = `${
      process.env.FRONTEND_URL || req.get("origin")
    }/shared-stats/${filterId}`;

    return sendResponse(res, 200, "Magic link generated successfully", {
      magicLink,
      filterId,
      expiresAt,
    });
  } catch (error) {
    console.error(error);
    return sendError(next, error.message, 500);
  }
});

// Get Shared Filter Stats
const getSharedFilterStats = asyncHandler(async (req, res, next) => {
  try {
    const { filterId } = req.params;

    // Single query — populate everything needed in one round-trip
    const sharedFilter = await SharedFilter.findOne({
      filterId,
      isActive: true,
    }).populate({
      path: "campaignFilterId",
      select: "filteredData filters exclusions misc campaignId dataType",
    });

    if (!sharedFilter) return sendError(next, "Link not found", 404);
    if (new Date() > sharedFilter.expiresAt) return sendError(next, "Link expired", 410);

    // ===== DEVICE + IP TRACKING =====
    const ip = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || req.ip;
    const userAgent = req.headers["user-agent"] || "unknown";
    const deviceId = `${ip}_${userAgent}`;

    const existingDevice = sharedFilter.accessDevices.find((d) => d.deviceId === deviceId);
    if (!existingDevice) {
      if (sharedFilter.accessDevices.length >= sharedFilter.allowedDevices) {
        return sendError(next, "You do not have access to open this link", 403);
      }
      sharedFilter.accessDevices.push({
        deviceId, ip, userAgent,
        firstAccessAt: new Date(),
        lastAccessAt: new Date(),
      });
    } else {
      existingDevice.lastAccessAt = new Date();
    }
    sharedFilter.views += 1;
    sharedFilter.lastViewedAt = new Date();

    // ===== CROSS-TAB — return cached snapshot; recompute if missing or format changed =====
    const cf = sharedFilter.campaignFilterId;

    // Use the snapshot saved at generation time — only updates when "Generate & Share Link" is clicked
    let crossTabData = sharedFilter.misc?.crossTabSnapshot || null;

    if (!crossTabData && cf) {
      // First-time fallback: compute and cache if no snapshot exists
      try {
        crossTabData = await computeCrossTabSnapshot(cf);
        sharedFilter.misc = { ...(sharedFilter.misc || {}), crossTabSnapshot: crossTabData };
        sharedFilter.markModified("misc");
      } catch (e) {
        console.error("[SharedStats CrossTab]", e.message);
      }
    }

    // ===== COMPANY MATCH STATS =====
    // withData is stored on the filter at apply-time (misc.clientCompaniesWithData) so
    // we can read it directly without any extra DB work. matched/notMatched/duplicates
    // still require a live ClientMatchEntry count.
    let matchStats = null;
    try {
      if (cf?.campaignId && cf.dataType === "Client") {
        const campaignOid = cf.campaignId;

        // withData: prefer the pre-computed value saved at filter-apply time
        let withData = cf.misc?.clientCompaniesWithData ?? null;

        // matched: count unique client names for the filter's upload session
        const uploadSession = cf.misc?.uploadSession || null;
        let matchedCount = 0;

        if (uploadSession) {
          // New path: use uploadSession stored on the filter
          const matchedEntries = await ClientMatchEntry.find({
            campaignId: campaignOid, dataType: "Client",
            uploadSession, matchType: "complete",
          }).select("clientCompanyName inputName").lean();
          const matchedNameSet = new Set(
            matchedEntries.map((e) => e.clientCompanyName || e.inputName || "").filter(Boolean)
          );
          matchedCount = matchedNameSet.size;

          // withData fallback: if not pre-computed, derive from breakdown + entries
          if (withData == null) {
            const companyBreakdown = cf.filteredData?.companyBreakdown || [];
            const breakdownIds = new Set(companyBreakdown.map((e) => String(e.companyId)));
            const withDataNameSet = new Set();
            for (const e of matchedEntries) {
              if (e.companyId && breakdownIds.has(String(e.companyId))) {
                const name = e.clientCompanyName || e.inputName || "";
                if (name) withDataNameSet.add(name);
              }
            }
            withData = withDataNameSet.size;
          }
        } else {
          // Backward compat: old filters with companyMetaMap
          const rawMetaMap = cf.misc?.companyMetaMap || {};
          const clientCompanyNameMap = new Map();
          for (const [companyId, meta] of Object.entries(rawMetaMap)) {
            const clientName =
              meta.clientCompanyName ||
              meta.masterDbMatchedCompanyName ||
              meta.companyName ||
              "";
            if (clientName) clientCompanyNameMap.set(companyId, clientName);
          }

          if (clientCompanyNameMap.size === 0) {
            // Very old filters with no companyMetaMap — use latest session
            const metaDoc = await ClientMatchEntry.findOne({
              campaignId: campaignOid, matchType: "meta", dataType: "Client",
            }).sort({ uploadSession: -1 }).lean();
            if (metaDoc?.uploadSession) {
              const entries = await ClientMatchEntry.find({
                campaignId: campaignOid, dataType: "Client",
                uploadSession: metaDoc.uploadSession, matchType: "complete",
              }).select("companyId clientCompanyName inputName").lean();
              for (const e of entries) {
                if (e.companyId) {
                  const name = e.clientCompanyName || e.inputName || "";
                  if (name) clientCompanyNameMap.set(String(e.companyId), name);
                }
              }
            }
          }

          matchedCount = new Set(clientCompanyNameMap.values()).size;

          if (withData == null) {
            const companyBreakdown = cf.filteredData?.companyBreakdown || [];
            const withDataNameSet = new Set();
            for (const { companyId } of companyBreakdown) {
              const clientName = clientCompanyNameMap.get(String(companyId));
              if (clientName) withDataNameSet.add(clientName);
            }
            withData = withDataNameSet.size;
          }
        }

        if (matchedCount > 0 || (withData ?? 0) > 0) {
          const [notMatchedCount, duplicatesCount] = await Promise.all([
            ClientMatchEntry.countDocuments({ campaignId: campaignOid, dataType: "Client", matchType: "notMatched" }),
            ClientMatchEntry.countDocuments({ campaignId: campaignOid, dataType: "Client", matchType: "duplicate" }),
          ]);

          matchStats = {
            totalUploaded: matchedCount + notMatchedCount + duplicatesCount,
            matched: matchedCount,
            withData: withData ?? 0,
            notMatched: notMatchedCount,
            duplicates: duplicatesCount,
          };
        }
      }
    } catch (e) {
      console.error("[SharedStats matchStats]", e.message);
    }

    // Save tracking + optional cache update in one write
    await sharedFilter.save();

    return sendResponse(res, 200, "Success", {
      data: {
        campaignFilterId: { filteredData: cf?.filteredData },
        expiresAt: sharedFilter.expiresAt,
        revisionNo: sharedFilter.revisionNo,
        crossTabData,
        matchStats,
      },
    });
  } catch (error) {
    console.error(error);
    return sendError(next, error.message, 500);
  }
});

// Deactivate Shared Link (Soft Delete)
const deactivateSharedLink = asyncHandler(async (req, res, next) => {
  try {
    const { filterId } = req.params;
    const userId = req.user?._id;

    const sharedFilter = await SharedFilter.findOne({
      filterId,
      createdBy: userId,
      isActive: true,
    });

    if (!sharedFilter) {
      return sendError(next, "Shared link not found or unauthorized", 404);
    }

    await SharedFilter.findByIdAndUpdate(sharedFilter._id, {
      isActive: false,
    });

    return sendResponse(res, 200, "Shared link deactivated successfully");
  } catch (error) {
    console.error("Deactivate shared link error:", error);
    return sendError(next, error.message, 500);
  }
});

// Extend Link Expiry
const extendLinkExpiry = asyncHandler(async (req, res, next) => {
  try {
    const { filterId } = req.params;
    const { days = 7 } = req.body;
    const userId = req.user?._id;

    const sharedFilter = await SharedFilter.findOne({
      filterId,
      createdBy: userId,
      isActive: true,
    });

    if (!sharedFilter) {
      return sendError(next, "Shared link not found or unauthorized", 404);
    }

    // Extend expiry
    const newExpiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    await SharedFilter.findByIdAndUpdate(sharedFilter._id, {
      expiresAt: newExpiresAt,
    });

    return sendResponse(res, 200, "Link expiry extended successfully", {
      newExpiresAt,
    });
  } catch (error) {
    console.error("Extend link expiry error:", error);
    return sendError(next, error.message, 500);
  }
});

// GET: fetch saved company names for campaign and re-run matching
const getClientMatchData = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId } = req.params;
    if (!campaignId) return sendError(next, "Campaign ID is required", 400);

    // Fire the approvedIds DB query immediately so it runs in parallel with
    // whatever path (cache / DB / slow) we end up taking below.
    const latestDocPromise = ClientCompanyList.findOne({
      campaignId,
      dataType: "Client",
    })
      .sort({ updatedAt: -1 })
      .select("approvedIds rejectedIds")
      .lean()
      .catch(() => null); // never let this reject the whole handler

    // Helper: build response payload. Uses uploadHistory from the result object
    // when already cached — avoids any extra DB query on the fast path.
    const buildPayload = async (result) => {
      // tooLarge — load paginated first-page from DB and serve normally
      // (avoids the "too large" error screen; data is paginated so no OOM risk)
      if (result.tooLarge) {
        const dbResult = await loadMatchResultFromEntry(campaignId);
        if (dbResult) return buildPayload(dbResult); // recurse with DB data (not tooLarge)
        // DB not ready yet (race condition on very fast re-fetch) — fall through to error
        return {
          campaignId: String(campaignId),
          tooLarge: true,
          completelyMatchedCount: result.completelyMatchedCount ?? result.completeCount ?? 0,
          notMatchedCount: result.notMatchedCount ?? 0,
          duplicatesCount: result.duplicatesCount ?? 0,
          dncCount: 0,
          uploadSession: result.uploadSession || null,
          uploadHistory: result.uploadHistory || [],
        };
      }

      const latestDoc = await latestDocPromise;
      const approvedIds = (latestDoc?.approvedIds || []).map((e) => ({
        _id: String(e.companyId),
        Company_Name: e.Company_Name,
        inputName: e.inputName,
      }));
      const rejectedIds = (latestDoc?.rejectedIds || []).map((e) => ({
        _id: String(e.companyId),
        Company_Name: e.Company_Name,
        inputName: e.inputName,
      }));
      // uploadHistory is already on the result when loaded from DB or after persist backfill.
      // Only fall back to a DB query when it's genuinely missing (rare cold start).
      let history;
      if (result.uploadHistory !== undefined) {
        history = result.uploadHistory;
      } else if (result.uploadSession) {
        // Try new flat collection first; fall back to old chunked collection for legacy data
        history = await loadUploadHistoryFromEntry(
          campaignId,
          result.uploadSession
        );
      } else {
        history = [];
      }

      const allComplete = result.completelyMatched || [];
      const notMatch = result.notMatched || [];
      const dupEntries = result.duplicates || [];
      const dncEntries = result.dncEntries || [];

      const completeCount   = result.completeCount   ?? allComplete.length;
      const dncCount        = result.dncCount        ?? dncEntries.length;
      const notMatchedCount = result.notMatchedCount ?? notMatch.length;
      const duplicatesCount = result.duplicatesCount ?? 0;

      const completeHasMore   = result.completeHasMore   ?? allComplete.length > MATCH_PAGE_SIZE;
      const dncHasMore        = result.dncHasMore        ?? dncEntries.length > MATCH_PAGE_SIZE;
      const notMatchedHasMore = result.notMatchedHasMore ?? notMatch.length > MATCH_PAGE_SIZE;
      const duplicatesHasMore = result.duplicatesHasMore ?? false;

      let allCompleteEntries;
      if (result.allCompleteEntries !== undefined) {
        allCompleteEntries = result.allCompleteEntries;
      } else if (completeHasMore) {
        allCompleteEntries = allComplete.map((e) => ({
          _id: e._id,
          Company_Name: e.Company_Name,
          companySpecificId: e.companySpecificId || "",
          segment: e.segment || "",
          clientCompanyName: e.clientCompanyName || "",
        }));
      } else {
        allCompleteEntries = null;
      }

      return {
        campaignId: String(campaignId),
        completeCount,
        dncCount,
        notMatchedCount,
        duplicatesCount,
        completeHasMore,
        dncHasMore,
        notMatchedHasMore,
        duplicatesHasMore,
        uploadSession: result.uploadSession || null,
        uploadHistory: history,
        approvedIds,
        rejectedIds,
        completelyMatched: allComplete.slice(0, MATCH_PAGE_SIZE),
        dncEntries: dncEntries.slice(0, MATCH_PAGE_SIZE),
        allCompleteEntries,
        partiallyMatched: [],
        notMatched: notMatch.slice(0, MATCH_PAGE_SIZE),
        duplicates: dupEntries.slice(0, MATCH_PAGE_SIZE),
      };
    };

    // ── Fast path: return from in-memory or Redis cache ──────────────────────
    const cached = await getCachedMatchResult(campaignId);
    if (cached) {
      return sendResponse(
        res,
        200,
        "Client match data fetched",
        await buildPayload(cached)
      );
    }

    // ── DB path: cache miss — try new flat collection first, then old chunks ──
    // latestDocPromise already started above — loadMatchResultFromEntry runs in parallel with it.
    const dbResult = await loadMatchResultFromEntry(campaignId);
    if (dbResult) {
      console.log(
        `[getClientMatchData] Loaded from DB for campaign ${campaignId}`
      );
      if (!dbResult.tooLarge) setCachedMatchResult(campaignId, dbResult);
      return sendResponse(
        res,
        200,
        "Client match data fetched",
        await buildPayload(dbResult)
      );
    }

    // ── Slow path: nothing persisted — read saved names and re-run matching ───
    const docs = await ClientCompanyList.find({
      campaignId,
      dataType: "Client",
    })
      .sort({ updatedAt: -1 })
      .select("companyNames")
      .lean();

    if (!docs.length || !docs.some((d) => d.companyNames?.length)) {
      return sendResponse(res, 200, "No match data found", null);
    }

    const allCompanyNames = docs.flatMap((d) => d.companyNames || []);

    const slowMatchRows = allCompanyNames.map((name) => ({ name }));

    const dbIndex = await getOrBuildDbIndex();
    const slowCompleteMap = new Map();
    const notMatchedRows = [];
    const REMATCH_BATCH = 500;

    for (let i = 0; i < slowMatchRows.length; i += REMATCH_BATCH) {
      await yieldControl();
      const { completelyMatched: bc, notMatched: bn } = matchBatch(
        slowMatchRows.slice(i, i + REMATCH_BATCH),
        dbIndex,
        getSuggestionsLimit,
        MAX_CANDIDATES
      );
      for (const entry of bc) slowCompleteMap.set(String(entry._id), entry);
      notMatchedRows.push(...bn);
    }
    const completelyMatched = [...slowCompleteMap.values()];
    const notMatched = notMatchedRows;
    const uploadSession = new Date().toISOString();

    const slowCounts = {
      completeCount: completelyMatched.length,
      partialCount: 0,
      notMatchedCount: notMatched.length,
      duplicatesCount: 0,
    };
    const slowTooLarge = isResultTooLarge(slowCounts);

    if (!slowTooLarge) {
      setCachedMatchResult(campaignId, {
        completelyMatched,
        partiallyMatched: [],
        notMatched,
        duplicates: [],
        uploadSession,
      });
    }

    persistToEntryCollection(campaignId, {
      completelyMatched,
      partiallyMatched: [],
      notMatched,
      uploadSession,
      counts: slowCounts,
    }).catch((e) => console.error("[getClientMatchData] Background persist failed:", e.message));

    if (slowTooLarge) {
      setCachedMatchResult(campaignId, {
        tooLarge: true,
        uploadSession,
        completelyMatchedCount: slowCounts.completeCount,
        notMatchedCount: slowCounts.notMatchedCount,
        duplicatesCount: 0,
        uploadHistory: [],
      });
      return sendResponse(res, 200, "Client match data fetched",
        await buildPayload({ tooLarge: true, uploadSession, ...slowCounts, uploadHistory: [] })
      );
    }

    return sendResponse(res, 200, "Client match data fetched",
      await buildPayload({ completelyMatched, partiallyMatched: [], notMatched, duplicates: [], uploadSession })
    );
  } catch (err) {
    return sendError(next, err.message, 500);
  }
});

// PATCH: persist approve/reject action — stores { companyId, Company_Name }
// GET: fetch a specific historical upload session (read-only, no approvals)
const getClientMatchSessionData = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId, uploadSession } = req.params;
    if (!campaignId || !uploadSession) {
      return sendError(next, "campaignId and uploadSession are required", 400);
    }

    // Try new flat collection first
    const entryMeta = await ClientMatchEntry.findOne({
      campaignId,
      dataType: "Client",
      uploadSession,
      matchType: "meta",
    }).lean();

    if (entryMeta) {
      const counts = entryMeta.counts || {};
      if (isResultTooLarge(counts)) {
        return sendResponse(res, 200, "Historical session fetched", {
          uploadSession,
          tooLarge: true,
          completelyMatchedCount: counts.completeCount ?? 0,
          partiallyMatchedCount: counts.partialCount ?? 0,
          notMatchedCount: counts.notMatchedCount ?? 0,
          duplicatesCount: counts.duplicatesCount ?? 0,
        });
      }

      const base = { campaignId, dataType: "Client", uploadSession };
      const PG = MATCH_PAGE_SIZE;

      // Partial: only inputName — no suggestions needed for history view.
      // ClientCompanyList fetched in parallel to resolve approved/rejected status.
      const [
        completeDocs,
        partialDocs,
        notMatchedDocs,
        duplicateDocs,
        clientList,
      ] = await Promise.all([
        ClientMatchEntry.find({ ...base, matchType: "complete" })
          .select("companyId companyName matchedWith companySpecificId segment clientCompanyName")
          .limit(PG + 1)
          .lean(),
        ClientMatchEntry.find({ ...base, matchType: "partial" })
          .select("inputName")
          .lean(),
        ClientMatchEntry.find({ ...base, matchType: "notMatched" })
          .select("inputName clientCompanyName companySpecificId segment")
          .limit(PG + 1)
          .lean(),
        ClientMatchEntry.find({ ...base, matchType: "duplicate" })
          .select("inputName clientCompanyName companySpecificId segment")
          .limit(PG + 1)
          .lean(),
        ClientCompanyList.findOne({ campaignId, dataType: "Client" })
          .sort({ updatedAt: -1 })
          .select("approvedIds rejectedIds")
          .lean(),
      ]);

      // Build inputName → approved company name map and rejected set from ClientCompanyList
      const approvedByInput = new Map();
      const rejectedByInput = new Set();
      for (const e of clientList?.approvedIds || []) {
        if (e.inputName) approvedByInput.set(e.inputName, e.Company_Name || "");
      }
      for (const e of clientList?.rejectedIds || []) {
        if (e.inputName) rejectedByInput.add(e.inputName);
      }

      return sendResponse(res, 200, "Historical session fetched", {
        uploadSession,
        counts: {
          completeCount:    counts.completeCount    ?? 0,
          notMatchedCount:  counts.notMatchedCount  ?? 0,
          duplicatesCount:  counts.duplicatesCount  ?? 0,
        },
        completelyMatched: completeDocs.slice(0, PG).map((d) => ({
          _id: d.companyId,
          Company_Name: d.companyName,
          matchedWith: d.matchedWith || d.inputName,
          clientCompanyName: d.clientCompanyName || "",
          ...(d.companySpecificId
            ? { companySpecificId: d.companySpecificId }
            : {}),
          ...(d.segment ? { segment: d.segment } : {}),
        })),
        completeHasMore: completeDocs.length > PG,
        // Partial history: simplified — inputName + approval status only (no suggestions)
        partiallyMatched: partialDocs.map((d) => {
          const inp = d.inputName || "";
          const approvedName = approvedByInput.get(inp);
          const isRejected = rejectedByInput.has(inp);
          return {
            inputName: inp,
            status: approvedName
              ? "approved"
              : isRejected
              ? "rejected"
              : "pending",
            approvedCompanyName: approvedName || null,
          };
        }),
        notMatched: notMatchedDocs.slice(0, PG).map((d) => ({
          inputName: d.inputName || "",
          clientCompanyName: d.clientCompanyName || "",
          companySpecificId: d.companySpecificId || "",
          segment: d.segment || "",
        })),
        notMatchedHasMore: notMatchedDocs.length > PG,
        duplicates: duplicateDocs.slice(0, PG).map((d) => ({
          inputName: d.inputName || "",
          clientCompanyName: d.clientCompanyName || "",
          companySpecificId: d.companySpecificId || "",
          segment: d.segment || "",
        })),
        duplicatesHasMore: duplicateDocs.length > PG,
      });
    }

    return sendError(next, "Session not found", 404);
  } catch (err) {
    return sendError(next, err.message, 500);
  }
});

const updateClientMatchAction = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId } = req.params;
    const { companyId, companyName, inputName, type, action } = req.body;
    // type: "approved" | "rejected"
    // action: "add" | "remove"
    // inputName: the uploaded company name (row identifier) so restore knows
    //            which partial row this decision belongs to

    if (!campaignId || !companyId || !type || !action) {
      return sendError(
        next,
        "campaignId, companyId, type and action are required",
        400
      );
    }

    const field = type === "approved" ? "approvedIds" : "rejectedIds";
    // Pull by both companyId AND inputName so two rows with the same DB company
    // but different input names are tracked independently.
    const pullMatch = inputName ? { companyId, inputName } : { companyId };
    const filter = { campaignId, dataType: "Client" };
    const sortOpt = { sort: { updatedAt: -1 } };

    if (action === "add") {
      // Remove any existing entry for this (companyId, inputName) pair first
      // to prevent duplicates, then push the new entry.
      await ClientCompanyList.findOneAndUpdate(
        filter,
        { $pull: { [field]: pullMatch } },
        sortOpt
      );
      await ClientCompanyList.findOneAndUpdate(
        filter,
        {
          $push: {
            [field]: {
              companyId,
              Company_Name: companyName,
              inputName: inputName || "",
            },
          },
        },
        { ...sortOpt, upsert: true }
      );
    } else {
      await ClientCompanyList.findOneAndUpdate(
        filter,
        { $pull: { [field]: pullMatch } },
        sortOpt
      );
    }

    const updated = await ClientCompanyList.findOne(
      filter,
      "approvedIds rejectedIds",
      sortOpt
    );
    return sendResponse(res, 200, "Action saved", {
      approvedCount: updated?.approvedIds?.length ?? 0,
      rejectedCount: updated?.rejectedIds?.length ?? 0,
    });
  } catch (err) {
    return sendError(next, err.message, 500);
  }
});

/**
 * GET /filtration/clientMatchEntries/:campaignId
 * Paginated endpoint for large match datasets.
 * Query params: matchType (complete|partial|notMatched|duplicate|dnc), uploadSession, page (0-based), limit (max 500)
 */
const getClientMatchEntries = asyncHandler(async (req, res, next) => {
  try {
    const { campaignId } = req.params;
    const {
      matchType = "complete",
      uploadSession,
      page = 0,
      limit = 100,
    } = req.query;
    if (!campaignId) return sendError(next, "Campaign ID is required", 400);

    // Resolve session: use provided or fall back to latest
    let session = uploadSession;
    if (!session) {
      const meta = await ClientMatchEntry.findOne({
        campaignId,
        dataType: "Client",
        matchType: "meta",
      })
        .sort({ uploadSession: -1 })
        .lean();
      if (!meta)
        return sendResponse(res, 200, "No data found", {
          entries: [],
          total: 0,
          hasMore: false,
        });
      session = meta.uploadSession;
    }

    // Allow up to 50 K entries per request (used by frontend download flow).
    const skip = parseInt(page) * Math.min(parseInt(limit), 50_000);
    const lim = Math.min(parseInt(limit), 50_000);

    const selectByType = {
      complete:   "companyId companyName matchedWith companySpecificId segment clientCompanyName",
      partial:    "inputName clientCompanyName companySpecificId segment suggestions",
      notMatched: "inputName clientCompanyName companySpecificId segment remark",
      duplicate:  "inputName clientCompanyName companySpecificId segment",
      dnc:        "inputName clientCompanyName companySpecificId segment",
    };
    const projection = selectByType[matchType] || "inputName";

    const baseQuery = {
      campaignId,
      dataType: "Client",
      uploadSession: session,
      matchType,
    };

    const [docs, total] = await Promise.all([
      ClientMatchEntry.find(baseQuery)
        .select(projection)
        .sort({ _id: 1 })
        .skip(skip)
        .limit(lim + 1)
        .lean(),
      ClientMatchEntry.countDocuments(baseQuery),
    ]);

    const hasMore = docs.length > lim;
    const page_docs = hasMore ? docs.slice(0, lim) : docs;

    let entries;
    if (matchType === "complete") {
      entries = page_docs.map((d) => ({
        _id: d.companyId,
        Company_Name: d.companyName,
        matchedWith: d.matchedWith,
        ...(d.companySpecificId ? { companySpecificId: d.companySpecificId } : {}),
        ...(d.segment ? { segment: d.segment } : {}),
        ...(d.clientCompanyName ? { clientCompanyName: d.clientCompanyName } : {}),
      }));
    } else if (matchType === "dnc") {
      entries = page_docs.map((d) => ({
        inputName: d.inputName || "",
        clientCompanyName: d.clientCompanyName || "",
        companySpecificId: d.companySpecificId || "",
        segment: d.segment || "",
      }));
    } else if (matchType === "partial") {
      entries = page_docs.map((d) => ({
        inputName: d.inputName,
        suggestions: d.suggestions || [],
        ...(d.companySpecificId ? { companySpecificId: d.companySpecificId } : {}),
        ...(d.segment ? { segment: d.segment } : {}),
        ...(d.clientCompanyName ? { clientCompanyName: d.clientCompanyName } : {}),
      }));
    } else if (matchType === "notMatched") {
      entries = page_docs.map((d) => ({
        inputName: d.inputName || "",
        clientCompanyName: d.clientCompanyName || "",
        companySpecificId: d.companySpecificId || "",
        segment: d.segment || "",
        remark: d.remark || "",
      }));
    } else if (matchType === "duplicate") {
      entries = page_docs.map((d) => ({
        inputName: d.inputName || "",
        clientCompanyName: d.clientCompanyName || "",
        companySpecificId: d.companySpecificId || "",
        segment: d.segment || "",
      }));
    } else {
      entries = page_docs.map((d) => d.inputName);
    }

    return sendResponse(res, 200, "Entries fetched", {
      entries,
      total,
      hasMore,
      uploadSession: session,
      page: parseInt(page),
      limit: lim,
    });
  } catch (err) {
    return sendError(next, err.message, 500);
  }
});

// ─── Dynamic cross-tab endpoint ───────────────────────────────────────────────
// Maps user-facing field keys → MongoDB field expressions + whether a $lookup is needed
const CROSS_TAB_FIELD_MAP = {
  // Denormalized onto Contact after MasterDB migration — no $lookup needed
  Industry:        { expr: "$Industry",        needsLookup: false },
  Sub_Industry:    { expr: "$Sub_Industry",    needsLookup: false },
  Turnover_Range:  { expr: "$Turnover_Range",  needsLookup: false },
  Employees_Range: { expr: "$Employees_Range", needsLookup: false },
  Company_Segment: { expr: "$Company_Segment", needsLookup: false },
  Job_Seniority:   { expr: "$Job_Seniority",   needsLookup: false },
  Job_Function:    { expr: "$Job_Function",     needsLookup: false },
  Gender:          { expr: "$Gender",           needsLookup: false, allowedValues: ["Male", "Female"] },
  Contact_City:    { expr: "$Contact_City",     needsLookup: false },
  Contact_Region:  { expr: "$Contact_Region",   needsLookup: false },
  Contact_State:   { expr: "$Contact_State",    needsLookup: false },
  Contact_Country: { expr: "$Contact_Country",  needsLookup: false },
};

// Wraps a field expression to always produce a string, never an object/null/array
const toStrExpr = (fieldExpr) => ({
  $convert: { input: fieldExpr, to: "string", onError: "Unknown", onNull: "Unknown" },
});

// Builds a $match stage filtering _addFields output to allowedValues when defined
const buildAllowedValuesMatch = (defAndAlias) => {
  const match = {};
  for (const { def, alias } of defAndAlias) {
    if (def.allowedValues?.length) match[alias] = { $in: def.allowedValues };
  }
  return Object.keys(match).length ? match : null;
};

/**
 * GET /filtration/crossTab/:campaignFilterId
 * Query: rowField=X  colField=Y  (colField can be "A+B" for combined col)
 * Re-runs the stored filter's criteria with dynamic row/column dimensions.
 */
const getCrossTab = asyncHandler(async (req, res, next) => {
  try {
    const { campaignFilterId } = req.params;
    const { rowField: qRowField, colField: qColField } = req.query;

    if (!campaignFilterId) {
      return sendError(next, "campaignFilterId is required", 400);
    }

    const stored = await CampaignFilter.findById(campaignFilterId)
      .select("filters exclusions misc campaignId")
      .lean();
    if (!stored) return sendError(next, "Filter not found", 404);

    // Resolve format: explicit params > saved preference > default
    const rowField = qRowField || stored.misc?.preferredFormat?.rowField || "Industry";
    const colField = qColField || stored.misc?.preferredFormat?.colField || "Job_Seniority";

    // If explicit params provided, persist as preferred format (fire-and-forget)
    if (qRowField || qColField) {
      CampaignFilter.updateOne(
        { _id: campaignFilterId },
        { $set: { "misc.preferredFormat": { rowField, colField } } }
      ).exec().catch(() => {});
    }

    const rowDef = CROSS_TAB_FIELD_MAP[rowField];
    const colKeys = colField.split("+").map((f) => f.trim());
    const colDefs = colKeys.map((k) => CROSS_TAB_FIELD_MAP[k]);

    if (!rowDef || colDefs.some((d) => !d)) {
      return sendError(next, "Invalid rowField or colField value", 400);
    }

    const preLookup = buildPreLookupMatch(
      stored.filters || [],
      stored.exclusions || [],
      stored.misc?.companyIdsUsed || []
    );
    const postLookup = buildPostLookupMatch(
      stored.filters || [],
      stored.exclusions || []
    );

    // DNC exclusion — keep cross-tab counts consistent with filter counts
    if (stored.campaignId) {
      const ctCampaign = await Campaign.findById(stored.campaignId).select("brandName").lean();
      const ctDncIds   = await getDncCompanyIdsForBrand(ctCampaign?.brandName);
      if (ctDncIds.length > 0) {
        if (preLookup.Company_ID) {
          preLookup.$and = (preLookup.$and || []).concat({ Company_ID: { $nin: ctDncIds } });
        } else {
          preLookup.Company_ID = { $nin: ctDncIds };
        }
      }
    }

    const needsLookup =
      rowDef.needsLookup || colDefs.some((d) => d.needsLookup);

    const lookupStages = needsLookup
      ? [
          {
            $lookup: {
              from: "companies",
              localField: "Company_ID",
              foreignField: "_id",
              as: "company_info",
            },
          },
          { $unwind: { path: "$company_info", preserveNullAndEmptyArrays: true } },
          ...(Object.keys(postLookup).length ? [{ $match: postLookup }] : []),
        ]
      : [];

    // ── Nested (two column dimensions) ──────────────────────────────────────
    if (colDefs.length > 1) {
      const outerDef = colDefs[0]; // primary col picker → outer group header
      const innerDef = colDefs[1]; // secondary col picker → inner sub-column

      const allowedMatch = buildAllowedValuesMatch([
        { def: rowDef,   alias: "_rowVal"   },
        { def: outerDef, alias: "_outerVal" },
        { def: innerDef, alias: "_innerVal" },
      ]);

      const pipeline = [
        { $match: preLookup },
        ...lookupStages,
        {
          $addFields: {
            _rowVal:   toStrExpr(rowDef.expr),
            _outerVal: toStrExpr(outerDef.expr),
            _innerVal: toStrExpr(innerDef.expr),
          },
        },
        ...(allowedMatch ? [{ $match: allowedMatch }] : []),
        {
          $group: {
            _id: { row: "$_rowVal", outer: "$_outerVal", inner: "$_innerVal" },
            count: { $sum: 1 },
          },
        },
        {
          $group: {
            _id: null,
            data: {
              $push: {
                row:   "$_id.row",
                outer: "$_id.outer",
                inner: "$_id.inner",
                count: "$count",
              },
            },
            totalContacts: { $sum: "$count" },
          },
        },
      ];

      const result = (
        await Contact.aggregate(pipeline, { allowDiskUse: true })
      )[0] || { data: [], totalContacts: 0 };
      const { data, totalContacts } = result;

      const rows       = [...new Set(data.map((d) => d.row))].sort();
      const outerCols  = [...new Set(data.map((d) => d.outer))].sort();
      const innerCols  = [...new Set(data.map((d) => d.inner))].sort();

      // crossTab[row][outer][inner] = count
      const crossTab        = {};
      const rowTotals       = {};
      const outerTotals     = {}; // total per outer group
      const outerInnerTotals = {}; // total per outer+inner combo (for grand-total row)

      rows.forEach((r) => {
        crossTab[r] = {};
        rowTotals[r] = 0;
        outerCols.forEach((o) => {
          crossTab[r][o] = {};
          innerCols.forEach((i) => { crossTab[r][o][i] = 0; });
        });
      });
      outerCols.forEach((o) => {
        outerTotals[o] = 0;
        outerInnerTotals[o] = {};
        innerCols.forEach((i) => { outerInnerTotals[o][i] = 0; });
      });

      data.forEach(({ row, outer, inner, count }) => {
        if (crossTab[row]?.[outer]) crossTab[row][outer][inner] = count;
        rowTotals[row]  = (rowTotals[row]  || 0) + count;
        outerTotals[outer] = (outerTotals[outer] || 0) + count;
        if (outerInnerTotals[outer]) {
          outerInnerTotals[outer][inner] = (outerInnerTotals[outer][inner] || 0) + count;
        }
      });

      return sendResponse(res, 200, "Cross-tab generated", {
        nested: true,
        rows,
        outerCols,
        innerCols,
        crossTab,
        rowTotals,
        outerTotals,
        outerInnerTotals,
        totalContacts,
        rowField,
        colField,
      });
    }

    // ── Flat (single column dimension) ──────────────────────────────────────
    const flatAllowedMatch = buildAllowedValuesMatch([
      { def: rowDef,      alias: "_rowVal" },
      { def: colDefs[0],  alias: "_colVal" },
    ]);

    const pipeline = [
      { $match: preLookup },
      ...lookupStages,
      {
        $addFields: {
          _rowVal: toStrExpr(rowDef.expr),
          _colVal: toStrExpr(colDefs[0].expr),
        },
      },
      ...(flatAllowedMatch ? [{ $match: flatAllowedMatch }] : []),
      {
        $group: {
          _id: { row: "$_rowVal", col: "$_colVal" },
          count: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: null,
          data: {
            $push: { row: "$_id.row", col: "$_id.col", count: "$count" },
          },
          totalContacts: { $sum: "$count" },
        },
      },
    ];

    const result = (
      await Contact.aggregate(pipeline, { allowDiskUse: true })
    )[0] || { data: [], totalContacts: 0 };
    const { data, totalContacts } = result;

    const rows = [...new Set(data.map((d) => d.row))].sort();
    const cols = [...new Set(data.map((d) => d.col))].sort();

    const crossTab = {};
    const rowTotals = {};
    const colTotals = {};
    rows.forEach((r) => {
      crossTab[r] = {};
      rowTotals[r] = 0;
      cols.forEach((c) => { crossTab[r][c] = 0; });
    });
    cols.forEach((c) => { colTotals[c] = 0; });
    data.forEach(({ row, col, count }) => {
      crossTab[row][col] = count;
      rowTotals[row] = (rowTotals[row] || 0) + count;
      colTotals[col] = (colTotals[col] || 0) + count;
    });

    return sendResponse(res, 200, "Cross-tab generated", {
      nested: false,
      rows,
      cols,
      crossTab,
      rowTotals,
      colTotals,
      totalContacts,
      rowField,
      colField,
    });
  } catch (err) {
    return sendError(next, err.message, 500);
  }
});

/**
 * PATCH /filtration/:filterId/tag
 * Saves a user-defined tag label onto misc.tag — no other fields touched.
 */
const updateFilterTag = asyncHandler(async (req, res, next) => {
  try {
    const { filterId } = req.params;
    const { tag } = req.body;

    if (!filterId) return sendError(next, "filterId is required", 400);

    const updated = await CampaignFilter.findByIdAndUpdate(
      filterId,
      { $set: { "misc.tag": typeof tag === "string" ? tag.trim() : "" } },
      { new: true, select: "_id misc" }
    );

    if (!updated) return sendError(next, "Filter not found", 404);

    return sendResponse(res, 200, "Tag updated", {
      tag: updated.misc?.tag ?? "",
    });
  } catch (err) {
    return sendError(next, err.message || "Failed to update tag", 500);
  }
});

/**
 * GET /filtration/downloadFilteredData?campaignFilterId=xxx
 * Re-runs the saved filter and streams results as an Excel file.
 */
const downloadFilteredData = asyncHandler(async (req, res, next) => {
  try {
    const { campaignFilterId } = req.query;
    if (!campaignFilterId) return sendError(next, "campaignFilterId is required", 400);

    const filter = await CampaignFilter.findById(campaignFilterId).lean();
    if (!filter) return sendError(next, "Filter not found", 404);
    const { filters = [], exclusions = [], misc = {} } = filter;
    const companyIds = misc.companyIdsUsed || [];

    // For Client data: build companyId → clientCompanyName map from the upload session
    // that was active when the filter was applied.  Using uploadSession (stored on the
    // filter at apply-time) keeps each filter pointing to its own upload list even after
    // re-uploads, without storing the full map in the MongoDB document.
    const isClientData = filter.dataType === "Client";
    const clientCompanyNameMap = new Map();
    if (isClientData) {
      const uploadSession = misc.uploadSession || null;
      if (uploadSession) {
        // New path: use the per-filter upload session stored at apply-time
        const entries = await ClientMatchEntry.find({
          campaignId: filter.campaignId, dataType: "Client",
          uploadSession, matchType: "complete",
        }).select("companyId clientCompanyName inputName").lean();
        for (const e of entries) {
          if (e.companyId) {
            const name = e.clientCompanyName || e.inputName || "";
            if (name) clientCompanyNameMap.set(String(e.companyId), name);
          }
        }
      } else {
        // Backward compat: old filters that have companyMetaMap stored in misc
        const metaMap = misc.companyMetaMap || {};
        for (const [companyId, meta] of Object.entries(metaMap)) {
          const clientName =
            meta.clientCompanyName ||
            meta.masterDbMatchedCompanyName ||
            meta.companyName ||
            "";
          if (clientName) clientCompanyNameMap.set(companyId, clientName);
        }
      }
    }

    const preLookup  = buildPreLookupMatch(filters, exclusions, companyIds);
    const postLookup = buildPostLookupMatch(filters, exclusions);

    // DNC exclusion
    const dlCampaign = await Campaign.findById(filter.campaignId).select("brandName").lean();
    const dlDncIds   = await getDncCompanyIdsForBrand(dlCampaign?.brandName);
    if (dlDncIds.length > 0) {
      if (preLookup.Company_ID) {
        preLookup.$and = (preLookup.$and || []).concat({ Company_ID: { $nin: dlDncIds } });
      } else {
        preLookup.Company_ID = { $nin: dlDncIds };
      }
    }

    const pipeline   = buildAssignPipeline(preLookup, postLookup);

    req.setTimeout(600000); // 10 min for large datasets

    const cursor = Contact.collection.aggregate(pipeline, { allowDiskUse: true });

    const rows = [];
    for await (const row of cursor) {
      rows.push({
        ...(isClientData ? { Client_Company_Name: clientCompanyNameMap.get(String(row.company_info?._id)) || "" } : {}),
        Company_Name:              row.company_info?.Company_Name || "",
        Company_ID_Kestone:        row.company_info?.Company_ID_Kestone || "",
        Industry:                  row.company_info?.Industry || "",
        Sub_Industry:              row.company_info?.Sub_Industry || "",
        Company_Segment:           row.company_info?.Company_Segment || "",
        Employees_Range:           row.company_info?.Employees_Range || "",
        Turnover_Range:            row.company_info?.Turnover_Range || "",
        Website:                   row.company_info?.Website || "",
        Year_Founded:              row.company_info?.Year_Founded || "",
        Company_Source:            row.company_info?.Company_Source || "",
        Company_LinkedIn_Profile:  row.company_info?.Company_LinkedIn_Profile || "",
        Company_Phone1:            row.company_info?.Company_Phone1 || "",
        Company_Phone2:            row.company_info?.Company_Phone2 || "",
        Contact_ID:                row.Contact_ID || "",
        Contact_Source:            row.Contact_Source || "",
        Contact_Create_Date:       row.Contact_Create_Date || "",
        Salutation:                row.Salutation || "",
        First_Name:                row.First_Name || "",
        Last_Name:                 row.Last_Name || "",
        Full_Name:                 row.Full_Name || "",
        Gender:                    row.Gender || "",
        Job_Title:                 row.Job_Title || "",
        Job_Seniority:             row.Job_Seniority || "",
        Job_Seniority_Secondary:   row.Job_Seniority_Secondary || "",
        Job_Seniority_Tertiary:    row.Job_Seniority_Tertiary || "",
        Job_Function:              row.Job_Function || "",
        Contact_Address_1:         row.Contact_Address_1 || "",
        Contact_Address_2:         row.Contact_Address_2 || "",
        Contact_Address_3:         row.Contact_Address_3 || "",
        Contact_City:              row.Contact_City || "",
        Contact_Pin:               row.Contact_Pin || "",
        Contact_State:             row.Contact_State || "",
        Contact_Region:            row.Contact_Region || "",
        Contact_Country:           row.Contact_Country || "",
        Contact_STD_ISD_Code:      row.Contact_STD_ISD_Code || "",
        Contact_Location_Tier:     row.Contact_Location_Tier || "",
        Contact_Direct_Phone1:     row.Contact_Direct_Phone1 || "",
        Contact_Direct_Phone2:     row.Contact_Direct_Phone2 || "",
        Contact_Extn_No:           row.Contact_Extn_No || "",
        Mobile_No:                 row.Mobile_No || "",
        Office_Email_1:            row.Office_Email_1 || "",
        Office_Email_2:            row.Office_Email_2 || "",
        Personal_Email1:           row.Personal_Email1 || "",
        Personal_Email2:           row.Personal_Email2 || "",
        Contact_LinkedIn_Profile:  row.Contact_LinkedIn_Profile || "",
        Data_Source:               row.Contact_Source || "",
        Calling_Status:            row.Telecalling_Remarks || "",
        Last_Engagement:           row.Last_Engagement_Details?.eventStatus || "",
      });
    }

    if (!rows.length) return sendError(next, "No data found for this filter", 404);

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, "Filtered Data");
    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="filtered_data_${campaignFilterId}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    return sendError(next, err.message || "Download failed", 500);
  }
});

// ── NeverBounce Sync ──────────────────────────────────────────────────────────
const EMAIL_FIELDS = ["Office_Email_1", "Office_Email_2", "Personal_Email1", "Personal_Email2"];

/**
 * Async runner — called after the HTTP response is sent.
 * Stages:
 *   1. Find CallingData contacts with no never_bounce data
 *   2. Check which already have data in MasterDB → quick-sync them (free)
 *   3. For the rest → call NeverBounce API in batches of NB_BATCH_SIZE
 *   4. bulkWrite results to MasterDB + CallingData
 */
async function runNeverBounceSync(jobId, campaignId) {
  // CampaignId is stored as a plain String in CallingData — do NOT cast to ObjectId
  const campaignIdStr = String(campaignId);

  // ── Stage 1: find contacts without never_bounce data ──────────────────────
  updateMatchJob(jobId, "Finding contacts without NeverBounce data…", 2);

  const callingDocs = await CallingData.find(
    { CampaignId: campaignIdStr, $or: [{ never_bounce: { $exists: false } }, { never_bounce: { $size: 0 } }] },
    { Contact_ID: 1, Office_Email_1: 1, Office_Email_2: 1, Personal_Email1: 1, Personal_Email2: 1 }
  ).lean();

  if (!callingDocs.length) {
    updateMatchJob(jobId, "All contacts already have NeverBounce data.", 100);
    completeMatchJob(jobId, { totalUpdated: 0, alreadyDone: 0, verified: 0 });
    return;
  }

  updateMatchJob(jobId, `Found ${callingDocs.length} contacts to process…`, 5);

  const contactIds = callingDocs.map((d) => d.Contact_ID).filter(Boolean);

  // ── Stage 2: check MasterDB — which ones already have never_bounce ────────
  updateMatchJob(jobId, "Checking MasterDB for existing NeverBounce data…", 8);

  const masterWithData = await Contact.find(
    { Contact_ID: { $in: contactIds }, "never_bounce.0": { $exists: true } },
    { Contact_ID: 1, never_bounce: 1 }
  ).lean();

  const masterDataMap = new Map(masterWithData.map((c) => [c.Contact_ID, c.never_bounce]));
  const alreadyInMaster = callingDocs.filter((d) => masterDataMap.has(d.Contact_ID));
  const needsVerification = callingDocs.filter((d) => !masterDataMap.has(d.Contact_ID));

  // ── Stage 3: quick-sync the contacts already in MasterDB ─────────────────
  let masterSyncCount = 0;
  if (alreadyInMaster.length) {
    updateMatchJob(jobId, `Syncing ${alreadyInMaster.length} contacts from MasterDB cache…`, 10);
    const quickOps = alreadyInMaster.map((d) => ({
      updateOne: {
        filter: { CampaignId: campaignIdStr, Contact_ID: d.Contact_ID },
        update: { $set: { never_bounce: masterDataMap.get(d.Contact_ID) } },
      },
    }));
    const r = await CallingData.bulkWrite(quickOps, { ordered: false });
    masterSyncCount = r.modifiedCount;
  }

  // ── Stage 4: NeverBounce API for contacts with no data anywhere ───────────
  let totalVerified = 0;
  let totalUpdated  = 0;

  if (needsVerification.length) {
    // Priority: Office_Email_1 → Office_Email_2 → Personal_Email1 → Personal_Email2
    // Pick FIRST non-empty valid email per contact — only 1 email sent to NeverBounce per contact.
    const emailToContacts = new Map(); // email → [{ contactId, emailField }]

    for (const doc of needsVerification) {
      let chosenEmail = null;
      let chosenField = null;
      for (const field of EMAIL_FIELDS) {
        const raw = doc[field];
        if (!raw) continue;
        const email = raw.toLowerCase().trim();
        // Basic validity: must contain @ and have chars on both sides
        if (!email || !email.includes("@") || email.indexOf("@") === 0) continue;
        chosenEmail = email;
        chosenField = field;
        break;
      }
      if (!chosenEmail) continue;

      if (!emailToContacts.has(chosenEmail)) emailToContacts.set(chosenEmail, []);
      emailToContacts.get(chosenEmail).push({ contactId: doc.Contact_ID, emailField: chosenField });
    }

    const uniqueEmails = [...emailToContacts.keys()];
    const totalBatches = Math.ceil(uniqueEmails.length / NB_BATCH_SIZE);

    updateMatchJob(
      jobId,
      `Submitting ${uniqueEmails.length} emails to NeverBounce (${totalBatches} batch${totalBatches > 1 ? "es" : ""})…`,
      15
    );

    for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
      const batchEmails = uniqueEmails.slice(batchIdx * NB_BATCH_SIZE, (batchIdx + 1) * NB_BATCH_SIZE);
      const batchLabel  = `Batch ${batchIdx + 1}/${totalBatches}`;

      // Poll progress callback
      const onProgress = (processed, total, jobStatus) => {
        const batchPct  = total > 0 ? Math.round((processed / total) * 100) : 0;
        const overallPct = 15 + Math.round(((batchIdx + batchPct / 100) / totalBatches) * 70);
        updateMatchJob(jobId, `${batchLabel}: NeverBounce processing… ${batchPct}%`, overallPct);
      };

      updateMatchJob(jobId, `${batchLabel}: Submitting to NeverBounce…`, 15 + Math.round((batchIdx / totalBatches) * 70));

      // Call NeverBounce — returns Map: email → { result, id }
      const resultsMap = await verifyEmailBatch(batchEmails, onProgress);
      totalVerified += resultsMap.size;

      // Build per-contact never_bounce entry from results (1 email per contact)
      const contactNbMap = new Map(); // contactId → { email, email_field, status, id }

      for (const [email, { result, id }] of resultsMap) {
        const contacts = emailToContacts.get(email) ?? [];
        for (const { contactId, emailField } of contacts) {
          contactNbMap.set(contactId, [{ email, email_field: emailField, status: result, id }]);
        }
      }

      if (!contactNbMap.size) continue;

      updateMatchJob(
        jobId,
        `${batchLabel}: Updating MasterDB + CallingData…`,
        15 + Math.round(((batchIdx + 0.9) / totalBatches) * 70)
      );

      // ── bulkWrite MasterDB ──────────────────────────────────────────────
      const masterOps = [];
      for (const [contactId, nbArr] of contactNbMap) {
        masterOps.push({
          updateOne: {
            filter: { Contact_ID: contactId },
            update: { $set: { never_bounce: nbArr } },
          },
        });
      }
      await Contact.bulkWrite(masterOps, { ordered: false });

      // ── bulkWrite CallingData ───────────────────────────────────────────
      const callingOps = [];
      for (const [contactId, nbArr] of contactNbMap) {
        callingOps.push({
          updateOne: {
            filter: { CampaignId: campaignIdStr, Contact_ID: contactId },
            update: { $set: { never_bounce: nbArr } },
          },
        });
      }
      const callingResult = await CallingData.bulkWrite(callingOps, { ordered: false });
      totalUpdated += callingResult.modifiedCount;
    }
  }

  updateMatchJob(
    jobId,
    `Done! Synced from MasterDB: ${masterSyncCount} · NeverBounce verified: ${totalVerified} · Updated: ${totalUpdated + masterSyncCount} of ${callingDocs.length}`,
    99
  );
  completeMatchJob(jobId);
}

/**
 * POST /filtration/syncNeverBounce/:campaignId
 * Kicks off an async NeverBounce sync job and returns a jobId for SSE tracking.
 */
const syncNeverBounce = asyncHandler(async (req, res) => {
  const { campaignId } = req.params;
  const jobId = createMatchJob();

  // Respond immediately — SSE client will track progress
  // Wrap in { data: ... } so hitApi (res.data.data) stores the jobId correctly in Redux
  res.json({ success: true, data: { jobId } });

  // Run async (errors caught internally and pushed to SSE)
  runNeverBounceSync(jobId, campaignId).catch((err) => {
    console.error("[syncNeverBounce] Fatal:", err.message);
    failMatchJob(jobId, err.message);
  });
});

/**
 * GET /filtration/neverBounceSyncStatus/:jobId
 * SSE stream — reuses the same matchJobStore as company matching.
 */
const getNeverBounceSyncStatus = (req, res) => {
  const { jobId } = req.params;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const send = (event) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      // client disconnected
    }
  };

  const listener = (event) => {
    send(event);
    if (event.type === "complete" || event.type === "error") {
      unsubscribeMatchJob(jobId, listener);
      res.end();
    }
  };

  const found = subscribeMatchJob(jobId, listener);

  if (!found) {
    send({ type: "error", error: "Job not found" });
    return res.end();
  }

  req.on("close", () => {
    unsubscribeMatchJob(jobId, listener);
  });
};

export {
  callingDataFilter,
  callingDataFilterLightweight,
  getCampaignFiltersByCampaignId,
  getPrevCampFiltersByCampaignId,
  assignCallingDataToCampaign,
  companiesMatchedDataWithExcel,
  getMatchJobStatus,
  clientCallingDataFilter,
  assignCallingDataToCampaignClientSuggested,
  assignCallingDataToCampaignBoth,
  generateMagicLink,
  getSharedFilterStats,
  deactivateSharedLink,
  extendLinkExpiry,
  getClientMatchData,
  getClientMatchSessionData,
  updateClientMatchAction,
  getCrossTab,
  getClientMatchEntries,
  updateFilterTag,
  downloadFilteredData,
  syncNeverBounce,
  getNeverBounceSyncStatus,
};
