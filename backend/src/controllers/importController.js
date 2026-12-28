const XLSX = require('xlsx');
const multer = require('multer');
const Lead = require('../models/Lead');
const { mapExcelRow } = require('../utils/excelMapper');
const { validateRow } = require('../utils/rowValidator');

/**
 * Checks whether two values are "meaningfully different" for the purpose of
 * deciding whether a lead needs updating. Treats '', null, and undefined as
 * equivalent (all meaning "no value") so we don't flag a change just because
 * one side uses null and the other uses an empty string.
 */
function isChanged(incoming, existing) {
  const a = incoming == null ? '' : String(incoming).trim();
  const b = existing == null ? '' : String(existing).trim();
  return a !== b;
}

/**
 * Builds an update object from an imported row, applying only the fields
 * that:
 *   (a) are present (non-empty) in the Excel row, AND
 *   (b) are different from what is already stored.
 *
 * Fields that are empty/absent in the Excel row are intentionally omitted so
 * we never overwrite meaningful data with a blank cell.
 *
 * Fields that control ownership / assignment / workflow state are NEVER
 * overwritten by an import:
 *   assignedTo, assignedBy, user, createdBy, status, followUpDate, leadSource
 *
 * @param {Object} mapped  - output of mapExcelRow
 * @param {Object} existing - existing Mongoose lead document
 * @returns {{ updates: Object, hasChanges: boolean }}
 */
function buildUpdateFromMapped(mapped, existing) {
  const updates = {};

  // Updatable string fields: only update when the incoming value is non-empty
  // and differs from what is already stored.
  const stringFields = [
    'name', 'number', 'remark', 'serviceType', 'propertyType',
    'locality', 'configuration', 'price', 'buildingName', 'address',
    'requirement', 'budget', 'stage', 'temperature', 'leadFrom'
  ];

  for (const field of stringFields) {
    const incoming = mapped[field];
    if (incoming !== '' && incoming !== null && incoming !== undefined) {
      if (isChanged(incoming, existing[field])) {
        updates[field] = incoming;
      }
    }
  }

  // Date field: only update when incoming parsed date is valid and differs.
  // We skip the date if parseDate returned "today" as a fallback (meaning the
  // cell was absent), since today's date is never meaningful as an update.
  if (mapped.date instanceof Date && !isNaN(mapped.date.getTime())) {
    const incomingStr = mapped.date.toISOString().slice(0, 10);
    const existingStr = existing.date
      ? new Date(existing.date).toISOString().slice(0, 10)
      : '';
    if (incomingStr !== existingStr) {
      updates.date = mapped.date;
    }
  }

  // lastContacted: only update when explicitly provided (non-null in mapped)
  if (mapped.lastContacted !== null && mapped.lastContacted !== undefined) {
    const incomingStr = mapped.lastContacted.toISOString().slice(0, 10);
    const existingStr = existing.lastContacted
      ? new Date(existing.lastContacted).toISOString().slice(0, 10)
      : '';
    if (incomingStr !== existingStr) {
      updates.lastContacted = mapped.lastContacted;
    }
  }

  return { updates, hasChanges: Object.keys(updates).length > 0 };
}

/**
 * POST /api/leads/import
 *
 * Smart import with upsert behaviour:
 *   NEW lead         → created (counted in `imported`)
 *   EXISTING, changed  → updated in-place (counted in `updated`)
 *   EXISTING, unchanged → skipped (counted in `unchanged`)
 *   Duplicate row in same file → skipped (counted in `fileDuplicates`)
 *   Invalid row      → skipped (counted in `invalid`)
 *
 * Matching key: normalized phone number (from normalizePhone).
 * Ownership / assignment fields are NEVER overwritten.
 * Empty Excel cells NEVER overwrite existing data.
 */
const importLeads = async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No file provided',
        statusCode: 400
      });
    }

    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    } catch (parseError) {
      return res.status(400).json({
        success: false,
        message: 'Failed to parse Excel file',
        statusCode: 400
      });
    }

    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet);

    // Header validation
    const headerMatrix = XLSX.utils.sheet_to_json(sheet, { header: 1 });
    const rawHeaders = Array.isArray(headerMatrix[0]) ? headerMatrix[0] : [];
    const headers = rawHeaders.map(h => String(h == null ? '' : h).trim());
    const requiredHeaders = ['Lead Name', 'Lead Phone Number'];
    const missingRequired = requiredHeaders.filter(h => !headers.includes(h));
    if (rows.length > 0 && missingRequired.length > 0) {
      return res.status(400).json({
        success: false,
        message:
          'The uploaded file does not follow the required CRM Excel format. ' +
          'Expected columns: Service Type, Property Type, Lead Date, Lead Name, ' +
          'Lead Phone Number, Locality, Configuration, Price, Building/Project Name, ' +
          'Address, Notes. ' +
          `Missing required column(s): ${missingRequired.join(', ')}.`,
        statusCode: 400
      });
    }

    const importingUserId = req.user.userId;

    // Fetch ALL existing leads (number + full document) in one query so we can
    // do upsert decisions without N+1 round-trips.
    const existingLeads = await Lead.find({});
    const existingByNumber = new Map(existingLeads.map(l => [l.number, l]));

    // Counters and detail arrays for the response
    let imported = 0;
    let updated  = 0;
    let unchanged = 0;
    const fileDuplicateDetails = [];
    const invalidDetails = [];
    const updatedDetails = [];
    const importedIds = [];   // _ids of newly created leads
    const updatedIds = [];    // _ids of updated existing leads
    const unchangedIds = [];  // _ids of unchanged existing leads
    const seenInFile = new Set();

    // Collect bulk-insert candidates (new leads)
    const toInsert = [];

    // Collect update operations (existing leads that changed)
    const updateOps = [];

    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const mapped = mapExcelRow(rows[i], importingUserId);

      // Basic validation (name + phone)
      const validation = validateRow(mapped);
      if (!validation.valid) {
        invalidDetails.push({
          row: rowNum,
          name: mapped.name || '(blank)',
          reason: validation.reason
        });
        continue;
      }

      const phone = mapped.number;

      // Intra-file duplicate: same phone appeared earlier in this upload
      if (seenInFile.has(phone)) {
        fileDuplicateDetails.push({ row: rowNum, name: mapped.name, number: phone });
        continue;
      }
      seenInFile.add(phone);

      const existing = existingByNumber.get(phone);

      if (!existing) {
        // ── Scenario A: new lead ──────────────────────────────────────────
        // If date was absent in the Excel row, remove it so the Lead model's
        // default (Date.now) applies rather than storing null/epoch.
        const leadData = { ...mapped };
        if (leadData.date == null) {
          delete leadData.date;
        }
        toInsert.push(leadData);
      } else {
        // ── Scenario B/C: lead already exists ────────────────────────────
        const { updates, hasChanges } = buildUpdateFromMapped(mapped, existing);

        if (hasChanges) {
          // Scenario B: data changed → update
          updateOps.push({ id: existing._id, updates });
          updatedDetails.push({
            row: rowNum,
            name: mapped.name,
            number: phone,
            fields: Object.keys(updates)
          });
        } else {
          // Scenario C: nothing changed → skip silently
          unchanged++;
          unchangedIds.push(existing._id);
        }
      }
    }

    // ── Execute new lead inserts ──────────────────────────────────────────
    if (toInsert.length > 0) {
      try {
        const result = await Lead.insertMany(toInsert, { ordered: false });
        imported = result.length;
        result.forEach(doc => importedIds.push(doc._id));
      } catch (err) {
        if (err.insertedDocs) {
          imported = err.insertedDocs.length;
          err.insertedDocs.forEach(doc => importedIds.push(doc._id));
        } else if (err.result && err.result.nInserted) {
          imported = err.result.nInserted;
        }
      }
    }

    // ── Execute updates one-by-one (safe; never touches ownership fields) ─
    for (const op of updateOps) {
      try {
        await Lead.findByIdAndUpdate(op.id, { $set: op.updates });
        updated++;
        updatedIds.push(op.id);
      } catch (err) {
        // Count as invalid if the update failed
        invalidDetails.push({
          row: '?',
          name: '?',
          reason: `Update failed for lead ${op.id}: ${err.message}`
        });
      }
    }

    res.status(200).json({
      success: true,
      message: 'Import completed',
      totalRows: rows.length,
      imported,
      updated,
      unchanged,
      // Keep 'duplicates' in the response as the total of intra-file duplicates
      // (backward-compatible key name used by the frontend modal)
      duplicates: fileDuplicateDetails.length,
      invalid: invalidDetails.length,
      duplicateDetails: fileDuplicateDetails,
      updatedDetails,
      invalidDetails,
      // ID arrays for "Send to Agent" feature
      importedIds: importedIds.map(id => id.toString()),
      updatedIds: updatedIds.map(id => id.toString()),
      unchangedIds: unchangedIds.map(id => id.toString())
    });
  } catch (error) {
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          message: 'File size exceeds 5 MB limit',
          statusCode: 400
        });
      }
    }
    next(error);
  }
};

module.exports = { importLeads };
