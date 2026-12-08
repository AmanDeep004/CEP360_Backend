import mongoose from "mongoose";
import { getPrimaryConnection } from "../config/db.js";

// Strips everything but digits, then a leading "91" country code, then a leading
// trunk "0" — same convention as the webhook/WhatsApp controllers' normalizeNumber,
// kept here so phoneLookup entries and incoming webhook numbers compare on identical values.
export const normalizePhoneDigits = (raw) => {
  if (!raw) return null;
  const digits = String(raw).replace(/[^0-9]/g, "").replace(/^91/, "").replace(/^0/, "");
  return digits || null;
};

// Builds the deduped set of normalized numbers used for O(1) indexed phone lookups
// (webhook contact resolution) instead of an unindexed multi-field regex scan.
export const computePhoneLookup = (doc) => {
  const values = [doc.Mobile_No, doc.Contact_Direct_Phone1, doc.Contact_Direct_Phone2]
    .map(normalizePhoneDigits)
    .filter(Boolean);
  return [...new Set(values)];
};

const PHONE_FIELDS = ["Mobile_No", "Contact_Direct_Phone1", "Contact_Direct_Phone2"];

const CallingDataSchema = new mongoose.Schema(
  {
    Contact_ID: { type: String, trim: true },
    Contact_Source: { type: String, trim: true },
    Contact_Create_Date: { type: String, trim: true },
    Salutation: { type: String, trim: true },
    First_Name: { type: String, trim: true },
    Last_Name: { type: String, trim: true },
    Full_Name: { type: String, trim: true },
    Gender: { type: String, trim: true },
    Job_Title: { type: String, trim: true },
    Job_Seniority: { type: String, trim: true },
    Job_Seniority_Secondary: { type: String, trim: true },
    Job_Seniority_Tertiary: { type: String, trim: true },
    Job_Function: { type: String, trim: true },
    Contact_Address_1: { type: String, trim: true },
    Contact_Address_2: { type: String, trim: true },
    Contact_Address_3: { type: String, trim: true },
    Contact_City: { type: String, trim: true },
    Contact_Pin: { type: String, trim: true },
    Contact_State: { type: String, trim: true },
    Contact_Region: { type: String, trim: true },
    Contact_Country: { type: String, trim: true },
    Contact_STD_ISD_Code: { type: String, trim: true },
    Contact_Location_Tier: { type: String, trim: true },
    Contact_Direct_Phone1: { type: String, trim: true },
    Contact_Direct_Phone2: { type: String, trim: true },
    Contact_Extn_No: { type: String, trim: true },
    Mobile_No: { type: String, trim: true },
    // Normalized (digits-only, no country/trunk code) copy of Mobile_No/Contact_Direct_Phone1/2,
    // kept in sync via hooks below. Lets webhook contact-resolution do an exact indexed match
    // instead of an unscoped 3-field suffix-regex scan across the whole collection.
    phoneLookup: { type: [String], default: [] },
    Office_Email_1: { type: String, trim: true },
    Office_Email_2: { type: String, trim: true },
    Personal_Email1: { type: String, trim: true },
    Personal_Email2: { type: String, trim: true },
    Contact_LinkedIn_Profile: { type: String, trim: true },
    Unsubscribe_Flag: { type: String, trim: true },
    Unsubscribe_Account_Tag: { type: String, trim: true },
    DND_Flag: { type: String, trim: true },
    DND_Account_Tag: { type: String, trim: true },
    EngagementPoints: { type: Number },
    Telecalling_Remarks: { type: String, trim: true },
    Last_Engagement_Details: {
      campaignId:          { type: String, trim: true },
      campaignName:        { type: String, trim: true },
      campaignType:        { type: String, trim: true },
      campaignStartDate:   { type: Date },
      campaignEndDate:     { type: Date },
      engagedAt:           { type: Date },
      Telecalling_Remarks: { type: String, trim: true },
      Agent_ID:            { type: String, trim: true },
      Agent_Name:          { type: String, trim: true },
      eventStatus: {
        type: String,
        enum: ["Registered", "Registered & Attended", null],
        default: null,
      },
    },

    // Master Company Fields
    Company_ID: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
    Company_Name: { type: String, trim: true },
    Company_ID_Kestone: { type: String, trim: true },
    // Affinity_ID_Dell: { type: String, trim: true },
    // Company_ID_Google: { type: String, trim: true },
    Company_Source: { type: String, trim: true },
    Year_Founded: { type: String, trim: true },
    Turnover_Range: { type: String, trim: true },
    Employees_Range: { type: String, trim: true },
    Industry: { type: String, trim: true },
    Sub_Industry: { type: String, trim: true },
    Company_Segment: { type: String, trim: true },
    Website: { type: String, trim: true },
    Company_LinkedIn_Profile: { type: String, trim: true },
    Company_Phone1: { type: String, trim: true },
    Company_Phone2: { type: String, trim: true },

    // Assignment/Meta Fields
    CampaignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Campaign",
      required: true,
    },
    UploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    source: {
      type: String,
      trim: true,
      // required: true,
    },
    batch: { type: String, trim: true },
    pmId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    pmName: { type: String, trim: true },
    agentId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reassigned_to: {
      status: { type: Boolean, default: false },
      previously_assigned_to: [
        {
          unassignedAt: { type: Date },
          agentId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
          },
        },
      ],
    },
    isRegistered: { type: Boolean, default: false },
    registeredOn: { type: Date, default: null },
    registrationSource: { type: String, default: "Not Registered" },

    // Virsa AI engagement data (synced per page load in agent database view)
    versa: {
      email:          { type: String,  default: null },
      registered:     { type: Boolean, default: null },
      // Legacy flat fields (old /email-status API) — kept for backward compat with existing DB docs
      send:           { type: Boolean, default: null },
      open:           { type: Boolean, default: null },
      click:          { type: Boolean, default: null },
      // Nested from new /user-status-bulk API shape
      emailStatus: {
        send:  { type: Boolean, default: null },
        open:  { type: Boolean, default: null },
        click: { type: Boolean, default: null },
      },
      whatsappStatus: {
        read:    { type: Boolean, default: null },
        replied: { type: Boolean, default: null },
      },
      telescriptData: { type: mongoose.Schema.Types.Mixed, default: null },
      exists:         { type: Boolean, default: null },
      syncedAt:       { type: Date,    default: null },
    },
    isAttended: { type: Boolean, default: false },
    callHistory: { type: mongoose.Schema.Types.ObjectId, ref: "CallHistory" },
    lastRemarks: { type: String, default: null },
    lastCallingDate: { type: Date, default: null },
    dataSourceType: {
      type: String,
      enum: [
        "Kestone",
        "Client",
        "Both",
        "ThirdParty",
        "IndividualSearchKestone",
        "External",
      ],
      required: false,
    },
    isDataSourceApproved: { type: Boolean, default: false },
    emailTemplates: [
      {
        messageId:       { type: String, trim: true, default: "" },
        templateId:      { type: String },
        templateName:    { type: String, trim: true },
        campaignId:      { type: String },
        recipientEmail:  { type: String, trim: true },
        recipientSource: { type: String, trim: true },
        status:          { type: String, trim: true },   // latest status
        timestamp:       { type: Date, default: Date.now },
        history: [
          {
            event:     { type: String, trim: true }, // sent|opened|clicked|failed|spam|unsubscribed|bounced
            timestamp: { type: Date, default: Date.now },
            reason:    { type: String, trim: true }, // for failed/bounced/spam
            url:       { type: String, trim: true }, // for clicked
          },
        ],
      },
    ],

    whatsappTemplates: [
      {
        waMessageId: { type: String }, // unique message identifier
        templateId: { type: String, trim: true },
        templateName: { type: String, trim: true },
        timestamp: { type: Date, default: Date.now },
        status: { type: String, trim: true },
        failureReason: { type: String, trim: true },
        templateDetails: { type: Object, default: {} },
        history: [
          {
            status: { type: String, trim: true },
            timestamp: { type: Date, default: Date.now },
            failureReason: { type: String, trim: true },
          },
        ],
      },
    ],
    priority: {
      isActive: { type: Boolean, default: false },
      priorityDate: { type: Date, default: null },
      setAt: { type: Date, default: null },
      note: { type: String, trim: true, default: "" },
    },
    // Campaign-level priority group assigned by presales
    priorityGroup: {
      no: { type: Number, default: null }, // 1, 2, 3…
      label: { type: String, default: null }, // "P-1", "P-2"…
      assignedAt: { type: Date, default: null },
      filters: { type: Object, default: null }, // snapshot of filters used
    },
    // Company exclusion flag — set by presales when the contact's company is in the exclusion list.
    // Contacts with companyExcluded: true are skipped when assigning priority groups.
    companyExcluded: { type: Boolean, default: false },
    companyExcludedAt: { type: Date, default: null },
    clientInfo: {
      companySpecificId:        { type: String, trim: true, default: "" },
      segment:                  { type: String, trim: true, default: "" },
      clientCompanyName:        { type: String, trim: true, default: "" }, // client's own company name
      masterDbMatchedCompanyName: { type: String, trim: true, default: "" }, // name used to match master DB
    },

    // NeverBounce email verification data — synced from MasterDB on assignment or via "Sync NeverBounce" button
    never_bounce: [
      {
        email:       { type: String, trim: true, lowercase: true },
        email_field: { type: String, trim: true },
        status: {
          type: String,
          trim: true,
          enum: ["valid", "invalid", "disposable", "catchall", "unknown", null],
          default: null,
        },
        id: { type: String, trim: true },
      },
    ],
    discrepencyInData: {
      status: { type: Boolean, default: false },
      chatHistory: { type: Array },
      misc: { type: Object, default: {} },
    },

    /**
     * Channel-level suppression set by the agent during a call.
     * Each channel tracks its own DND status independently so future
     * email / whatsapp suppression can be added without schema changes.
     *
     * scope:
     *   "campaign" — suppress only in this campaign
     *   "brand"    — suppress for all campaigns of this client company
     *   "global"   — suppress forever across all channels / campaigns
     */
    suppressions: {
      calling: {
        isDND: { type: Boolean, default: false },
        scope: {
          type: String,
          enum: ["campaign", "brand", "global"],
          default: null,
        },
        setAt: { type: Date, default: null },
        setBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        setByName: { type: String, trim: true, default: null },
      },
      email: {
        isDND: { type: Boolean, default: false },
        scope: {
          type: String,
          enum: ["campaign", "brand", "global"],
          default: null,
        },
        setAt: { type: Date, default: null },
        setBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        setByName: { type: String, trim: true, default: null },
      },
      whatsapp: {
        isDND: { type: Boolean, default: false },
        scope: {
          type: String,
          enum: ["campaign", "brand", "global"],
          default: null,
        },
        setAt: { type: Date, default: null },
        setBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        setByName: { type: String, trim: true, default: null },
      },
    },
  },
  {
    timestamps: true,
  }
);

// ── Keep phoneLookup in sync with the source phone fields ──────────────────────
// Covers Model.create() / doc.save() (new docs and full-doc edits).
CallingDataSchema.pre("validate", function (next) {
  if (this.isNew || PHONE_FIELDS.some((f) => this.isModified(f))) {
    this.phoneLookup = computePhoneLookup(this);
  }
  next();
});

// Covers bulk campaign-data uploads via Model.insertMany().
CallingDataSchema.pre("insertMany", function (next, docs) {
  (docs || []).forEach((doc) => {
    doc.phoneLookup = computePhoneLookup(doc);
  });
  next();
});

// Covers findByIdAndUpdate/findOneAndUpdate($set: {...}) — the pattern used by
// editcallingData/UpdateCallingData/setPriority — which bypass document middleware.
// Re-derives phoneLookup from whichever phone fields are in this $set plus whatever
// wasn't touched (fetched from the existing doc), so a partial update still lands
// on a fully-correct phoneLookup rather than a stale or incomplete one.
CallingDataSchema.pre(["findOneAndUpdate", "updateOne", "updateMany"], async function (next) {
  try {
    const update = this.getUpdate();
    const setOps = update && update.$set;
    if (!setOps || !PHONE_FIELDS.some((f) => f in setOps)) return next();

    const existing = await this.model.findOne(this.getQuery()).select(PHONE_FIELDS.join(" ")).lean();
    const merged = {
      Mobile_No:             setOps.Mobile_No             ?? existing?.Mobile_No,
      Contact_Direct_Phone1: setOps.Contact_Direct_Phone1 ?? existing?.Contact_Direct_Phone1,
      Contact_Direct_Phone2: setOps.Contact_Direct_Phone2 ?? existing?.Contact_Direct_Phone2,
    };
    setOps.phoneLookup = computePhoneLookup(merged);
    next();
  } catch (err) {
    next(err);
  }
});

// Webhook contact resolution (findCallingDataForNumber) — exact match on normalized
// digits instead of an unscoped 3-field suffix regex scan across the whole collection.
CallingDataSchema.index({ phoneLookup: 1 });

// Covers: CampaignId-only, CampaignId+agentId, and CampaignId+agentId+sort(createdAt) queries
CallingDataSchema.index({ CampaignId: 1, agentId: 1, createdAt: 1 });

// Fast remark/date filtering on agent list page (agentId-first for agent view)
CallingDataSchema.index({ agentId: 1, CampaignId: 1, lastRemarks: 1 });
CallingDataSchema.index({ agentId: 1, CampaignId: 1, lastCallingDate: 1 });

// PM view: filter by campaign + remark without agentId constraint
CallingDataSchema.index({ CampaignId: 1, lastRemarks: 1 });
CallingDataSchema.index({ CampaignId: 1, agentId: 1, lastRemarks: 1 });

// Duplicate detection (filtration controller: find by CampaignId + Contact_ID $in)
CallingDataSchema.index({ CampaignId: 1, Contact_ID: 1 });

// Priority list (agentId + priority.isActive filter + priority date sort)
CallingDataSchema.index({
  agentId: 1,
  "priority.isActive": 1,
  "priority.priorityDate": 1,
});

// Campaign-level priority group sorting
CallingDataSchema.index({ CampaignId: 1, "priorityGroup.no": 1 });

// Company exclusion filtering (presales priority assignment excludes these)
CallingDataSchema.index({ CampaignId: 1, companyExcluded: 1 });

// PM assignment view multi-filter: CampaignId + agentId + priorityGroup.label + lastRemarks
// Covers the most common combination of filters used together in getDatabaseByAssignment.
// batch regex and registrationSource/$ne filters are applied post-index on the narrowed set.
CallingDataSchema.index({ CampaignId: 1, agentId: 1, "priorityGroup.label": 1, lastRemarks: 1 });

// Agent calling list sorted by priority group (agent page query)
CallingDataSchema.index({ agentId: 1, "priorityGroup.no": 1 });

export default getPrimaryConnection().model("CallingData", CallingDataSchema);
