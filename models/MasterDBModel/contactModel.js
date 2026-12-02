import mongoose from "mongoose";
import { getSecondaryConnection } from "../../config/db.js";

const ContactSchema = new mongoose.Schema(
  {
    Contact_ID: { type: String, required: true, unique: true, trim: true },
    Contact_Source: { type: String, trim: true },
    Contact_Create_Date: { type: Date },
    Salutation: { type: String, trim: true },
    First_Name: { type: String, trim: true },
    Last_Name: { type: String, trim: true },
    Full_Name: { type: String, trim: true },
    Gender: { type: String, trim: true },
    Job_Title: { type: String, trim: true, index: true },
    Job_Seniority: { type: String, trim: true, index: true },
    Job_Seniority_Secondary: { type: String, trim: true },
    Job_Seniority_Tertiary: { type: String, trim: true },
    Job_Function: { type: String, trim: true, index: true },

    // Address
    Contact_Address_1: { type: String, trim: true },
    Contact_Address_2: { type: String, trim: true },
    Contact_Address_3: { type: String, trim: true },
    Contact_City: { type: String, trim: true, index: true },
    Contact_Pin: { type: String, trim: true },
    Contact_State: { type: String, trim: true, index: true },
    Contact_Region: { type: String, trim: true, index: true },
    Contact_Country: { type: String, trim: true, index: true },
    Contact_STD_ISD_Code: { type: String, trim: true },
    Contact_Location_Tier: { type: String, trim: true },

    // Phones
    Contact_Direct_Phone1: { type: String, trim: true, index: true },
    Contact_Direct_Phone2: { type: String, trim: true },
    Contact_Extn_No: { type: String, trim: true },
    Mobile_No: { type: String, trim: true, index: true },

    // Emails
    Office_Email_1: { type: String, trim: true, lowercase: true, index: true },
    Office_Email_2: { type: String, trim: true, lowercase: true },
    Personal_Email1: { type: String, trim: true, lowercase: true },
    Personal_Email2: { type: String, trim: true, lowercase: true },

    Contact_LinkedIn_Profile: { type: String, trim: true },

    // Flags (legacy string fields kept for backward compatibility)
    Unsubscribe_Flag: { type: String, trim: true },
    Unsubscribe_Account_Tag: { type: String, trim: true },
    DND_Flag: { type: String, trim: true },
    DND_Account_Tag: { type: String, trim: true },

    // ── Structured channel-level suppression ──────────────────────────────────
    // Global flags — set when scope is "global" for that channel.
    // Filtration stage uses these to exclude contacts from future campaigns.
    DND_Calling: { type: Boolean, default: false, index: true },
    DND_Email: { type: Boolean, default: false, index: true },
    DND_Whatsapp: { type: Boolean, default: false, index: true },

    // Brand-scoped suppression — one entry per brand that suppressed this contact.
    // Filtration stage queries: "DND_Calling_Companies.brandId": { $nin: [clientCompanyId] }
    DND_Calling_Companies: [
      {
        brandId: { type: String, trim: true },
        brandName: { type: String, trim: true },
        setAt: { type: Date, default: Date.now },
        setBy: { type: String, trim: true }, // agent userId
        setByName: { type: String, trim: true },
      },
    ],
    DND_Email_Companies: [
      {
        brandId: { type: String, trim: true },
        brandName: { type: String, trim: true },
        setAt: { type: Date, default: Date.now },
        setBy: { type: String, trim: true },
        setByName: { type: String, trim: true },
      },
    ],

    // Engagement
    Last_Engagement_Details: {
      campaignId: { type: String, trim: true }, // string (cross-DB ref — no populate)
      campaignName: { type: String, trim: true },
      campaignType: { type: String, trim: true },
      campaignStartDate: { type: Date },
      campaignEndDate: { type: Date },
      engagedAt: { type: Date }, // contact's last engagement date (from Last_Engagement_Date)
      Telecalling_Remarks: { type: String, trim: true },
      Agent_ID: { type: String, trim: true }, // string (cross-DB ref — no populate)
      Agent_Name: { type: String, trim: true },
      eventStatus: {
        type: String,
        enum: ["Registered", "Registered & Attended", null],
        default: null,
      },
    },

    // Extra
    BatchName: { type: String, required: true, trim: true },

    // Denormalized from Company — for 2Cr-scale filtration (eliminates $lookup)
    // READ-ONLY via API: synced automatically when Company fields change
    Industry: { type: String, trim: true, index: true },
    Sub_Industry: { type: String, trim: true, index: true },
    Company_Segment: { type: String, trim: true, index: true },
    Employees_Range: { type: String, trim: true },
    Turnover_Range: { type: String, trim: true },

    Company_ID: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      index: true,
    },
    discrepencyInData: {
      status: { type: Boolean, default: false },

      // Who flagged it
      flagged_at: { type: Date },
      flagged_by: { type: String, trim: true },
      flagged_by_name: { type: String, trim: true },

      // Which fields are discrepant
      fields: [
        {
          field_name: { type: String, trim: true },
          current_value: { type: mongoose.Schema.Types.Mixed },
          suggested_value: { type: mongoose.Schema.Types.Mixed },
          source: { type: String, trim: true }, // "LinkedIn", "Manual", "Import", "Client", etc.
        },
      ],

      // Resolution
      resolved_at: { type: Date },
      resolved_by: { type: String, trim: true },
      resolved_by_name: { type: String, trim: true },
      resolution: {
        type: String,
        trim: true,
        enum: ["accepted", "rejected", "corrected", null],
        default: null,
      },

      // Conversation thread between reporter ↔ DB manager
      chatHistory: [
        {
          message: { type: String, trim: true },
          sent_by: { type: String, trim: true },
          sent_by_name: { type: String, trim: true },
          sent_at: { type: Date, default: Date.now },
          role: {
            type: String,
            trim: true,
            enum: ["reporter", "db_manager", "system"],
          },
        },
      ],

      misc: { type: Object, default: {} },
    },

    EngagementPoints: { type: Number, default: 0, index: true },

    // ── NeverBounce email verification ────────────────────────────────────────
    // Array so multiple emails per contact can each be verified independently.
    // Each entry: { email, email_field, status, id }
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

    // ── Miscellaneous flexible data ───────────────────────────────────────────
    misc: { type: Object, default: {} },

    // ── Areas of Interest ─────────────────────────────────────────────────────
    aoi: [{ type: mongoose.Schema.Types.Mixed }],

    // ── Last Touched (per channel) ────────────────────────────────────────────
    last_touched: {
      calling: {
        date: { type: Date },
        status: { type: String, trim: true },
        platform: {
          type: String,
          trim: true,
          enum: ["Cep360", "Versa", "Events", null],
          default: null,
        },
      },
      email: {
        date: { type: Date },
        status: { type: String, trim: true },
        platform: {
          type: String,
          trim: true,
          enum: ["Cep360", "Versa", "Events", null],
          default: null,
        },
      },
      whatsapp: {
        date: { type: Date },
        status: { type: String, trim: true },
        campaign_id: { type: String, trim: true },
        campaign_name: { type: String, trim: true },
        platform: {
          type: String,
          trim: true,
          enum: ["Cep360", "Versa", "Events", null],
          default: null,
        },
      },
      linkedin: {
        date: { type: Date },
        status: { type: String, trim: true },
        campaign_id: { type: String, trim: true },
        campaign_name: { type: String, trim: true },
        platform: {
          type: String,
          trim: true,
          enum: ["Cep360", "Versa", "Campaign", "Events", null],
          default: null,
        },
      },
    },

    // ── LinkedIn enrichment ───────────────────────────────────────────────────
    linkedin: {
      date: { type: Date },
      status: {
        type: String,
        trim: true,
        enum: ["pending", "scraped", "failed", "not_found", null],
        default: null,
      },
      // Array of profile snapshot dicts (e.g. summary key-value pairs)
      profile_dict: [{ type: mongoose.Schema.Types.Mixed }],
      // Reference to the LinkedinScraped collection document
      scraped_data_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LinkedinScraped",
      },
    },
  },
  { timestamps: true }
);

// Index for default sort by createdAt
ContactSchema.index({ createdAt: -1 });

// Partial index — only indexes the ~0.1% of records flagged as bad data
// Every filtration query has { "discrepencyInData.status": { $ne: true } }
ContactSchema.index(
  { "discrepencyInData.status": 1 },
  { partialFilterExpression: { "discrepencyInData.status": true } }
);

// Compound text index for fast full-text search across key contact fields
ContactSchema.index(
  {
    First_Name: "text",
    Last_Name: "text",
    Full_Name: "text",
    Job_Title: "text",
    Office_Email_1: "text",
    Office_Email_2: "text",
    Personal_Email1: "text",
    Personal_Email2: "text",
    Contact_Direct_Phone1: "text",
    Contact_Direct_Phone2: "text",
    Mobile_No: "text",
    Contact_City: "text",
    Contact_State: "text",
    Contact_Country: "text",
  },
  { name: "contact_text_search" }
);

export default getSecondaryConnection().model("Contact", ContactSchema);
