// db/default-catalogue.js
// Starter catalogue seeded into a FRESH install so the centre is usable on
// day one (see utils/seed-catalogue.js). Sources, so nothing here is
// silently invented clinical content:
//   - "Full Blood Count (FBC)" + "Malaria Panel" panels and their reference
//     ranges: verbatim from the defaults already in test-configuration.html.
//     NOTE: the FBC ranges in the codebase cover 0-12 months only; adult
//     ranges do not exist yet and must be entered by the scientist.
//   - Other panels: names/specimen/container from the ordering fallback list
//     (patient-registration.html) and lab-reception.html's specimen map, with
//     standard analyte names/units but NO reference ranges (none exist in
//     the codebase) - ranges must be configured before relying on flagging.
//   - Imaging procedures: the 26-procedure list that sat unused in
//     db/seed.js (seedImagingProcedures was defined but never called),
//     plus Abdominopelvic Ultrasound (added 2026-12-23, Jacob's request).
//   - Malaria RDT (standalone), Stool R/E and H. pylori panels added
//     2026-12-23 from Jacob's real request list; qualitative fields only,
//     no invented reference ranges. Stool/H. pylori specimen+container
//     follow lab-reception.html's specimen map.
//   - Units: DEFAULT_UNITS from test-configuration.html, verbatim.
//   - Service prices: the existing defaults in shared/labcore-pricing.js.
//   - Lab/imaging prices: PLACEHOLDER round-number defaults in GHS
//     (placeholder: true). They exist only so billing works out of the box;
//     the centre MUST review and set real prices in Price Management
//     before go-live.
'use strict';

const PANELS = [
  {
    "id": "pan-1",
    "name": "Full Blood Count (FBC)",
    "code": "FBC",
    "categoryId": "cat-1",
    "description": "Complete blood count with red cell indices, white cell differential and platelets",
    "specimenType": "Whole Blood",
    "container": "EDTA Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "Hemoglobin",
        "code": "HB",
        "unit": "g/dL",
        "required": 1
      },
      {
        "name": "RBC",
        "code": "RBC",
        "unit": "x10^12/L",
        "required": 1
      },
      {
        "name": "Hematocrit / PCV",
        "code": "HCT",
        "unit": "%",
        "required": 1
      },
      {
        "name": "MCV",
        "code": "MCV",
        "unit": "fL",
        "required": 1
      },
      {
        "name": "MCH",
        "code": "MCH",
        "unit": "pg",
        "required": 1
      },
      {
        "name": "MCHC",
        "code": "MCHC",
        "unit": "g/dL",
        "required": 1
      },
      {
        "name": "RDW-CV",
        "code": "RDWCV",
        "unit": "%",
        "required": 1
      },
      {
        "name": "WBC",
        "code": "WBC",
        "unit": "x10^9/L",
        "required": 1
      },
      {
        "name": "Neutrophils",
        "code": "NEUT",
        "unit": "%",
        "required": 1
      },
      {
        "name": "Lymphocytes",
        "code": "LYMPH",
        "unit": "%",
        "required": 1
      },
      {
        "name": "Monocytes",
        "code": "MONO",
        "unit": "%",
        "required": 1
      },
      {
        "name": "Eosinophils",
        "code": "EOS",
        "unit": "%",
        "required": 1
      },
      {
        "name": "Basophils",
        "code": "BASO",
        "unit": "%",
        "required": 1
      },
      {
        "name": "Platelets",
        "code": "PLT",
        "unit": "x10^9/L",
        "required": 1
      },
      {
        "name": "MPV",
        "code": "MPV",
        "unit": "fL",
        "required": 0
      }
    ]
  },
  {
    "id": "pan-40",
    "name": "Malaria Panel",
    "code": "MALARIA",
    "categoryId": "cat-8",
    "description": "Malaria parasite detection and reporting",
    "specimenType": "Whole Blood",
    "container": "EDTA Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Malaria RDT",
        "code": "MRDT",
        "unit": "",
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ],
        "required": 1
      },
      {
        "name": "Malaria Species",
        "code": "MSPEC",
        "unit": "",
        "resultType": "categorical",
        "possibleValues": [
          "P. falciparum",
          "P. vivax",
          "P. malariae",
          "P. ovale",
          "Mixed infection",
          "Not identified"
        ],
        "normalValues": [
          "Not identified"
        ],
        "required": 0
      },
      {
        "name": "Parasite Density",
        "code": "PDENS",
        "unit": "parasites/µL",
        "required": 0
      }
    ]
  },
  {
    "id": "pan-lft",
    "name": "Liver Function Test",
    "code": "LFT",
    "categoryId": "cat-2",
    "description": "Liver enzymes, bilirubin and proteins",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "ALT",
        "code": "ALT",
        "unit": "U/L",
        "required": 1
      },
      {
        "name": "AST",
        "code": "AST",
        "unit": "U/L",
        "required": 1
      },
      {
        "name": "ALP",
        "code": "ALP",
        "unit": "U/L",
        "required": 1
      },
      {
        "name": "GGT",
        "code": "GGT",
        "unit": "U/L",
        "required": 1
      },
      {
        "name": "Total Bilirubin",
        "code": "TBIL",
        "unit": "µmol/L",
        "required": 1
      },
      {
        "name": "Direct Bilirubin",
        "code": "DBIL",
        "unit": "µmol/L",
        "required": 1
      },
      {
        "name": "Albumin",
        "code": "ALB",
        "unit": "g/L",
        "required": 1
      },
      {
        "name": "Total Protein",
        "code": "TPROT",
        "unit": "g/L",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-rft",
    "name": "Renal Function Test",
    "code": "RFT",
    "categoryId": "cat-2",
    "description": "Urea, creatinine and electrolytes",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "Urea",
        "code": "UREA",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "Creatinine",
        "code": "CREAT",
        "unit": "µmol/L",
        "required": 1
      },
      {
        "name": "Sodium",
        "code": "NA",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "Potassium",
        "code": "K",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "Chloride",
        "code": "CL",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "Bicarbonate",
        "code": "HCO3",
        "unit": "mmol/L",
        "required": 0
      }
    ]
  },
  {
    "id": "pan-lip",
    "name": "Lipid Profile",
    "code": "LIP",
    "categoryId": "cat-2",
    "description": "Cholesterol and triglycerides",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "Total Cholesterol",
        "code": "TCHOL",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "Triglycerides",
        "code": "TG",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "HDL Cholesterol",
        "code": "HDL",
        "unit": "mmol/L",
        "required": 1
      },
      {
        "name": "LDL Cholesterol",
        "code": "LDL",
        "unit": "mmol/L",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-rbs",
    "name": "Blood Glucose (RBS)",
    "code": "RBS",
    "categoryId": "cat-2",
    "description": "Random blood glucose",
    "specimenType": "Plasma",
    "container": "Fluoride Oxalate Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "Glucose",
        "code": "GLU",
        "unit": "mmol/L",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-fbg",
    "name": "Fasting Blood Glucose",
    "code": "FBG",
    "categoryId": "cat-2",
    "description": "Fasting blood glucose",
    "specimenType": "Plasma",
    "container": "Fluoride Oxalate Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "Glucose",
        "code": "GLU",
        "unit": "mmol/L",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-hba1c",
    "name": "HbA1c",
    "code": "HBA1C",
    "categoryId": "cat-2",
    "description": "Glycated haemoglobin",
    "specimenType": "Whole Blood",
    "container": "EDTA Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "HbA1c",
        "code": "HBA1C",
        "unit": "%",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-urine",
    "name": "Urinalysis",
    "code": "URINE",
    "categoryId": "cat-7",
    "description": "Urine dipstick examination",
    "specimenType": "Urine",
    "container": "Sterile Universal Container",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Appearance",
        "code": "UAPP",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Clear",
          "Slightly Cloudy",
          "Cloudy",
          "Turbid",
          "Bloody"
        ],
        "normalValues": [
          "Clear"
        ]
      },
      {
        "name": "pH",
        "code": "UPH",
        "unit": "pH",
        "required": 1
      },
      {
        "name": "Specific Gravity",
        "code": "USG",
        "unit": "",
        "required": 1
      },
      {
        "name": "Protein",
        "code": "UPROT",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Glucose",
        "code": "UGLU",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Ketones",
        "code": "UKET",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Blood",
        "code": "UBLOOD",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Leukocytes",
        "code": "ULEUK",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Nitrite",
        "code": "UNIT",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Bilirubin",
        "code": "UBIL",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      },
      {
        "name": "Urobilinogen",
        "code": "UURO",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Normal",
          "Increased"
        ],
        "normalValues": [
          "Normal"
        ]
      }
    ]
  },
  {
    "id": "pan-hiv",
    "name": "HIV Screening",
    "code": "HIV",
    "categoryId": "cat-4",
    "description": "HIV 1/2 screening test",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "HIV 1/2",
        "code": "HIV12",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Non-Reactive",
          "Reactive",
          "Invalid"
        ],
        "normalValues": [
          "Non-Reactive"
        ]
      }
    ]
  },
  {
    "id": "pan-hbsag",
    "name": "HBsAg",
    "code": "HBSAG",
    "categoryId": "cat-4",
    "description": "Hepatitis B surface antigen",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "HBsAg",
        "code": "HBSAG",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      }
    ]
  },
  {
    "id": "pan-hcv",
    "name": "HCV",
    "code": "HCV",
    "categoryId": "cat-4",
    "description": "Hepatitis C antibody",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Anti-HCV",
        "code": "AHCV",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      }
    ]
  },
  {
    "id": "pan-widal",
    "name": "Widal Test",
    "code": "WIDAL",
    "categoryId": "cat-4",
    "description": "Widal agglutination titres",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Salmonella Typhi O",
        "code": "WTO",
        "unit": "titre",
        "required": 1
      },
      {
        "name": "Salmonella Typhi H",
        "code": "WTH",
        "unit": "titre",
        "required": 1
      },
      {
        "name": "Salmonella Paratyphi A-H",
        "code": "WPAH",
        "unit": "titre",
        "required": 0
      },
      {
        "name": "Salmonella Paratyphi B-H",
        "code": "WPBH",
        "unit": "titre",
        "required": 0
      }
    ]
  },
  {
    "id": "pan-abo",
    "name": "Blood Group",
    "code": "ABO",
    "categoryId": "cat-9",
    "description": "ABO and Rhesus grouping",
    "specimenType": "Whole Blood",
    "container": "EDTA Tube",
    "resultType": "categorical",
    "status": "active",
    "tests": [
      {
        "name": "ABO Group",
        "code": "ABOGRP",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "A",
          "B",
          "AB",
          "O"
        ]
      },
      {
        "name": "Rh (D) Type",
        "code": "RH",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Positive",
          "Negative"
        ]
      }
    ]
  },
  {
    "id": "pan-crp",
    "name": "CRP",
    "code": "CRP",
    "categoryId": "cat-4",
    "description": "C-reactive protein",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "CRP",
        "code": "CRP",
        "unit": "mg/L",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-esr",
    "name": "ESR",
    "code": "ESR",
    "categoryId": "cat-1",
    "description": "Erythrocyte sedimentation rate",
    "specimenType": "Whole Blood",
    "container": "EDTA Tube",
    "resultType": "quantitative",
    "status": "active",
    "tests": [
      {
        "name": "ESR",
        "code": "ESR",
        "unit": "mm/hr",
        "required": 1
      }
    ]
  },
  {
    "id": "pan-hcg",
    "name": "Pregnancy Test (hCG)",
    "code": "HCG",
    "categoryId": "cat-5",
    "description": "Urine hCG pregnancy test",
    "specimenType": "Urine",
    "container": "Sterile Universal Container",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "hCG",
        "code": "HCG",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      }
    ]
  },
  {
    "id": "pan-syph",
    "name": "Syphilis Screening",
    "code": "SYPH",
    "categoryId": "cat-4",
    "description": "Syphilis (treponemal) screening",
    "specimenType": "Serum",
    "container": "Plain Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Syphilis",
        "code": "SYPH",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      }
    ]
  },
  {
    "id": "pan-mrdt",
    "name": "Malaria RDT",
    "code": "MRDT",
    "categoryId": "cat-8",
    "description": "Rapid diagnostic test for malaria (standalone, without species/density)",
    "specimenType": "Whole Blood",
    "container": "EDTA Tube",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Malaria RDT",
        "code": "MRDT",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      }
    ]
  },
  {
    "id": "pan-stool",
    "name": "Stool R/E",
    "code": "STOOLRE",
    "categoryId": "cat-3",
    "description": "Stool routine examination (macroscopy and microscopy)",
    "specimenType": "Stool",
    "container": "Sterile Universal Container",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "Appearance",
        "code": "STAPP",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Formed",
          "Semi-formed",
          "Loose",
          "Watery",
          "Bloody",
          "Mucoid"
        ],
        "normalValues": [
          "Formed"
        ]
      },
      {
        "name": "Mucus",
        "code": "STMUC",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Absent",
          "Present"
        ],
        "normalValues": [
          "Absent"
        ]
      },
      {
        "name": "Blood",
        "code": "STBLD",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Absent",
          "Present"
        ],
        "normalValues": [
          "Absent"
        ]
      },
      {
        "name": "Ova / Parasites",
        "code": "STOVA",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Not Seen",
          "Seen"
        ],
        "normalValues": [
          "Not Seen"
        ]
      },
      {
        "name": "Cysts",
        "code": "STCYST",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Not Seen",
          "Seen"
        ],
        "normalValues": [
          "Not Seen"
        ]
      },
      {
        "name": "Pus Cells",
        "code": "STPUS",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Not Seen",
          "Scanty",
          "Moderate",
          "Many"
        ],
        "normalValues": [
          "Not Seen"
        ]
      },
      {
        "name": "Red Blood Cells",
        "code": "STRBC",
        "unit": "",
        "required": 1,
        "resultType": "categorical",
        "possibleValues": [
          "Not Seen",
          "Scanty",
          "Moderate",
          "Many"
        ],
        "normalValues": [
          "Not Seen"
        ]
      },
      {
        "name": "Yeast Cells",
        "code": "STYST",
        "unit": "",
        "required": 0,
        "resultType": "categorical",
        "possibleValues": [
          "Not Seen",
          "Scanty",
          "Moderate",
          "Many"
        ],
        "normalValues": [
          "Not Seen"
        ]
      }
    ]
  },
  {
    "id": "pan-hpylori",
    "name": "H. pylori",
    "code": "HPYL",
    "categoryId": "cat-4",
    "description": "Helicobacter pylori stool antigen screening",
    "specimenType": "Stool",
    "container": "Sterile Universal Container",
    "resultType": "qualitative",
    "status": "active",
    "tests": [
      {
        "name": "H. pylori Antigen",
        "code": "HPAG",
        "unit": "",
        "required": 1,
        "resultType": "qualitative",
        "possibleValues": [
          "Negative",
          "Positive",
          "Invalid"
        ],
        "normalValues": [
          "Negative"
        ]
      }
    ]
  }
];

const REFERENCE_RANGES = {
  "pan-1": {
    "0-12 months": {
      "all": {
        "Hemoglobin": {
          "type": "quantitative",
          "min": 11.0,
          "max": 16.5,
          "criticalLow": 7.0,
          "criticalHigh": 20.0
        },
        "WBC": {
          "type": "quantitative",
          "min": 6.0,
          "max": 18.0,
          "criticalLow": 2.0,
          "criticalHigh": 30.0
        },
        "Platelets": {
          "type": "quantitative",
          "min": 150,
          "max": 450,
          "criticalLow": 50,
          "criticalHigh": 700
        }
      }
    }
  },
  "pan-40": {
    "all": {
      "all": {
        "Malaria RDT": {
          "type": "qualitative",
          "possibleValues": [
            "Negative",
            "Positive",
            "Invalid"
          ],
          "normalValues": [
            "Negative"
          ],
          "abnormalFlag": "H*"
        },
        "Malaria Species": {
          "type": "categorical",
          "possibleValues": [
            "P. falciparum",
            "P. vivax",
            "P. malariae",
            "P. ovale",
            "Mixed infection",
            "Not identified"
          ],
          "normalValues": [
            "Not identified"
          ],
          "abnormalFlag": "H*"
        },
        "Parasite Density": {
          "type": "quantitative",
          "min": 0,
          "max": 100000,
          "criticalLow": 0,
          "criticalHigh": 200000
        }
      }
    }
  }
};

const IMAGING_EXAMS = [
  {
    "id": "PROC-XR-CHEST-PA",
    "name": "X-Ray Chest PA",
    "modality": "XR",
    "bodyPart": "Chest",
    "code": "XR-CHEST-PA"
  },
  {
    "id": "PROC-XR-CHEST-AP",
    "name": "X-Ray Chest AP",
    "modality": "XR",
    "bodyPart": "Chest",
    "code": "XR-CHEST-AP"
  },
  {
    "id": "PROC-XR-CHEST-LAT",
    "name": "X-Ray Chest Lateral",
    "modality": "XR",
    "bodyPart": "Chest",
    "code": "XR-CHEST-LAT"
  },
  {
    "id": "PROC-XR-SKULL",
    "name": "X-Ray Skull AP/Lateral",
    "modality": "XR",
    "bodyPart": "Head",
    "code": "XR-SKULL"
  },
  {
    "id": "PROC-XR-CSPINE",
    "name": "X-Ray Spine Cervical",
    "modality": "XR",
    "bodyPart": "Cervical spine",
    "code": "XR-CSPINE"
  },
  {
    "id": "PROC-XR-LSPINE",
    "name": "X-Ray Spine Lumbar",
    "modality": "XR",
    "bodyPart": "Lumbar spine",
    "code": "XR-LSPINE"
  },
  {
    "id": "PROC-XR-ABD",
    "name": "X-Ray Abdomen Erect",
    "modality": "XR",
    "bodyPart": "Abdomen",
    "code": "XR-ABD"
  },
  {
    "id": "PROC-XR-PELVIS",
    "name": "X-Ray Pelvis",
    "modality": "XR",
    "bodyPart": "Pelvis",
    "code": "XR-PELVIS"
  },
  {
    "id": "PROC-XR-ULIMB",
    "name": "X-Ray Upper Limb",
    "modality": "XR",
    "bodyPart": "Limb",
    "code": "XR-ULIMB"
  },
  {
    "id": "PROC-XR-LLIMB",
    "name": "X-Ray Lower Limb",
    "modality": "XR",
    "bodyPart": "Limb",
    "code": "XR-LLIMB"
  },
  {
    "id": "PROC-CT-HEAD",
    "name": "CT Scan Head",
    "modality": "CT",
    "bodyPart": "Head",
    "code": "CT-HEAD"
  },
  {
    "id": "PROC-CT-CHEST",
    "name": "CT Scan Chest",
    "modality": "CT",
    "bodyPart": "Chest",
    "code": "CT-CHEST"
  },
  {
    "id": "PROC-CT-ABD",
    "name": "CT Scan Abdomen",
    "modality": "CT",
    "bodyPart": "Abdomen",
    "code": "CT-ABD"
  },
  {
    "id": "PROC-MRI-BRAIN",
    "name": "MRI Brain",
    "modality": "MRI",
    "bodyPart": "Brain",
    "code": "MRI-BRAIN"
  },
  {
    "id": "PROC-MRI-SPINE",
    "name": "MRI Spine",
    "modality": "MRI",
    "bodyPart": "Spine",
    "code": "MRI-SPINE"
  },
  {
    "id": "PROC-MG-BILAT",
    "name": "Mammogram Bilateral",
    "modality": "MG",
    "bodyPart": "Breast",
    "code": "MG-BILAT"
  },
  {
    "id": "PROC-FL-BARIUM",
    "name": "Fluoroscopy Barium Swallow",
    "modality": "FL",
    "bodyPart": "Oesophagus",
    "code": "FL-BARIUM"
  },
  {
    "id": "PROC-US-OBS",
    "name": "Obstetric Ultrasound",
    "modality": "US",
    "bodyPart": "Obstetric",
    "code": "US-OBS"
  },
  {
    "id": "PROC-US-ABD",
    "name": "Abdominal Ultrasound",
    "modality": "US",
    "bodyPart": "Abdomen",
    "code": "US-ABD"
  },
  {
    "id": "PROC-US-PELVIS",
    "name": "Pelvic Ultrasound",
    "modality": "US",
    "bodyPart": "Pelvis",
    "code": "US-PELVIS"
  },
  {
    "id": "PROC-US-TV",
    "name": "Transvaginal Ultrasound",
    "modality": "US",
    "bodyPart": "Pelvis",
    "code": "US-TV"
  },
  {
    "id": "PROC-US-THYROID",
    "name": "Thyroid Ultrasound",
    "modality": "US",
    "bodyPart": "Neck",
    "code": "US-THYROID"
  },
  {
    "id": "PROC-US-BREAST",
    "name": "Breast Ultrasound",
    "modality": "US",
    "bodyPart": "Breast",
    "code": "US-BREAST"
  },
  {
    "id": "PROC-US-SCROTAL",
    "name": "Scrotal Ultrasound",
    "modality": "US",
    "bodyPart": "Scrotum",
    "code": "US-SCROTAL"
  },
  {
    "id": "PROC-US-DOPPLER",
    "name": "Doppler Ultrasound",
    "modality": "US",
    "bodyPart": "Vascular",
    "code": "US-DOPPLER"
  },
  {
    "id": "PROC-US-ECHO",
    "name": "Echocardiogram",
    "modality": "US",
    "bodyPart": "Cardiac",
    "code": "US-ECHO"
  },
  {
    "id": "PROC-US-ABDPELV",
    "name": "Abdominopelvic Ultrasound",
    "modality": "US",
    "bodyPart": "Abdomen and Pelvis",
    "code": "US-ABDPELV"
  }
];

const UNITS = [
  {
    "id": "unit-gdl",
    "symbol": "g/dL",
    "name": "grams per decilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-gl",
    "symbol": "g/L",
    "name": "grams per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-mgdl",
    "symbol": "mg/dL",
    "name": "milligrams per decilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-mgl",
    "symbol": "mg/L",
    "name": "milligrams per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-ugdl",
    "symbol": "µg/dL",
    "name": "micrograms per decilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-umoll",
    "symbol": "µmol/L",
    "name": "micromoles per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-mmoll",
    "symbol": "mmol/L",
    "name": "millimoles per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-moll",
    "symbol": "mol/L",
    "name": "moles per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-ngml",
    "symbol": "ng/mL",
    "name": "nanograms per millilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-pgml",
    "symbol": "pg/mL",
    "name": "picograms per millilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-iu-l",
    "symbol": "IU/L",
    "name": "international units per litre",
    "category": "Enzyme Activity"
  },
  {
    "id": "unit-u-l",
    "symbol": "U/L",
    "name": "units per litre",
    "category": "Enzyme Activity"
  },
  {
    "id": "unit-ku-l",
    "symbol": "kU/L",
    "name": "kilo-units per litre",
    "category": "Enzyme Activity"
  },
  {
    "id": "unit-cells-ul",
    "symbol": "cells/µL",
    "name": "cells per microlitre",
    "category": "Cell Count"
  },
  {
    "id": "unit-x10-9-l",
    "symbol": "×10^9/L",
    "name": "times ten to the ninth per litre",
    "category": "Cell Count"
  },
  {
    "id": "unit-x10-12-l",
    "symbol": "×10^12/L",
    "name": "times ten to the twelfth per litre",
    "category": "Cell Count"
  },
  {
    "id": "unit-fl",
    "symbol": "fL",
    "name": "femtolitres",
    "category": "Volume"
  },
  {
    "id": "unit-pl",
    "symbol": "pL",
    "name": "picolitres",
    "category": "Volume"
  },
  {
    "id": "unit-ml",
    "symbol": "mL",
    "name": "millilitres",
    "category": "Volume"
  },
  {
    "id": "unit-ul",
    "symbol": "µL",
    "name": "microlitres",
    "category": "Volume"
  },
  {
    "id": "unit-percent",
    "symbol": "%",
    "name": "percent",
    "category": "Percentage"
  },
  {
    "id": "unit-pg",
    "symbol": "pg",
    "name": "picograms",
    "category": "Mass"
  },
  {
    "id": "unit-sec",
    "symbol": "s",
    "name": "seconds",
    "category": "Time"
  },
  {
    "id": "unit-min",
    "symbol": "min",
    "name": "minutes",
    "category": "Time"
  },
  {
    "id": "unit-inr",
    "symbol": "INR",
    "name": "international normalized ratio",
    "category": "Other"
  },
  {
    "id": "unit-ph",
    "symbol": "pH",
    "name": "pH units",
    "category": "Other"
  },
  {
    "id": "unit-cfu",
    "symbol": "CFU/mL",
    "name": "colony-forming units per millilitre",
    "category": "Other"
  },
  {
    "id": "unit-copies",
    "symbol": "copies/mL",
    "name": "copies per millilitre",
    "category": "Other"
  },
  {
    "id": "unit-od",
    "symbol": "OD",
    "name": "optical density",
    "category": "Other"
  },
  {
    "id": "unit-uhpf",
    "symbol": "/HPF",
    "name": "per high power field",
    "category": "Cell Count"
  },
  {
    "id": "unit-iuml",
    "symbol": "IU/mL",
    "name": "international units per millilitre",
    "category": "Enzyme Activity"
  },
  {
    "id": "unit-miu-l",
    "symbol": "mIU/L",
    "name": "milli-international units per litre",
    "category": "Enzyme Activity"
  },
  {
    "id": "unit-miu-ml",
    "symbol": "mIU/mL",
    "name": "milli-international units per millilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-mgl-feu",
    "symbol": "mg/L FEU",
    "name": "milligrams per litre FEU",
    "category": "Concentration"
  },
  {
    "id": "unit-ngl",
    "symbol": "ng/L",
    "name": "nanograms per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-ngdl",
    "symbol": "ng/dL",
    "name": "nanograms per decilitre",
    "category": "Concentration"
  },
  {
    "id": "unit-ngmlh",
    "symbol": "ng/mL/h",
    "name": "nanograms per millilitre per hour",
    "category": "Concentration"
  },
  {
    "id": "unit-parasites-ul",
    "symbol": "parasites/µL",
    "name": "parasites per microlitre",
    "category": "Cell Count"
  },
  {
    "id": "unit-pmol-l",
    "symbol": "pmol/L",
    "name": "picomoles per litre",
    "category": "Concentration"
  },
  {
    "id": "unit-mlmin173",
    "symbol": "mL/min/1.73m²",
    "name": "millilitres per minute per 1.73 square metres",
    "category": "Other"
  },
  {
    "id": "unit-ratio",
    "symbol": "ratio",
    "name": "ratio",
    "category": "Other"
  }
];

const PRICES = {
  "services": {
    "OPD": {
      "price": 30,
      "code": "SVC-OPD",
      "category": "consultation",
      "name": "OPD Consultation",
      "currency": "GHS"
    },
    "ER": {
      "price": 50,
      "code": "SVC-ER",
      "category": "consultation",
      "name": "Emergency Consultation",
      "currency": "GHS"
    },
    "Consultation": {
      "price": 80,
      "code": "SVC-CONS",
      "category": "consultation",
      "name": "Specialist Consultation",
      "currency": "GHS"
    },
    "Review": {
      "price": 40,
      "code": "SVC-REV",
      "category": "consultation",
      "name": "Review / Follow-up",
      "currency": "GHS"
    },
    "Nursing": {
      "price": 25,
      "code": "SVC-NRS",
      "category": "consultation",
      "name": "Nursing Procedure",
      "currency": "GHS"
    },
    "Pharmacy": {
      "price": 15,
      "code": "SVC-PHARM",
      "category": "consultation",
      "name": "Pharmacy Service",
      "currency": "GHS"
    },
    "Radiology": {
      "price": 20,
      "code": "SVC-RAD",
      "category": "consultation",
      "name": "Radiology Service",
      "currency": "GHS"
    },
    "Laboratory": {
      "price": 10,
      "code": "SVC-LAB",
      "category": "consultation",
      "name": "Laboratory Service",
      "currency": "GHS"
    },
    "Other": {
      "price": 0,
      "code": "SVC-OTHER",
      "category": "consultation",
      "name": "Other Service",
      "currency": "GHS"
    }
  },
  "labTests": {
    "Full Blood Count (FBC)": {
      "price": 60,
      "code": "FBC",
      "category": "cat-1",
      "name": "Full Blood Count (FBC)",
      "currency": "GHS",
      "placeholder": true
    },
    "Malaria Panel": {
      "price": 40,
      "code": "MALARIA",
      "category": "cat-8",
      "name": "Malaria Panel",
      "currency": "GHS",
      "placeholder": true
    },
    "Malaria RDT": {
      "price": 30,
      "code": "MRDT",
      "category": "cat-8",
      "name": "Malaria RDT",
      "currency": "GHS",
      "placeholder": true
    },
    "Liver Function Test": {
      "price": 120,
      "code": "LFT",
      "category": "cat-2",
      "name": "Liver Function Test",
      "currency": "GHS",
      "placeholder": true
    },
    "Renal Function Test": {
      "price": 100,
      "code": "RFT",
      "category": "cat-2",
      "name": "Renal Function Test",
      "currency": "GHS",
      "placeholder": true
    },
    "Lipid Profile": {
      "price": 110,
      "code": "LIP",
      "category": "cat-2",
      "name": "Lipid Profile",
      "currency": "GHS",
      "placeholder": true
    },
    "Blood Glucose (RBS)": {
      "price": 30,
      "code": "RBS",
      "category": "cat-2",
      "name": "Blood Glucose (RBS)",
      "currency": "GHS",
      "placeholder": true
    },
    "Fasting Blood Glucose": {
      "price": 30,
      "code": "FBG",
      "category": "cat-2",
      "name": "Fasting Blood Glucose",
      "currency": "GHS",
      "placeholder": true
    },
    "HbA1c": {
      "price": 90,
      "code": "HBA1C",
      "category": "cat-2",
      "name": "HbA1c",
      "currency": "GHS",
      "placeholder": true
    },
    "Urinalysis": {
      "price": 40,
      "code": "URINE",
      "category": "cat-7",
      "name": "Urinalysis",
      "currency": "GHS",
      "placeholder": true
    },
    "HIV Screening": {
      "price": 50,
      "code": "HIV",
      "category": "cat-4",
      "name": "HIV Screening",
      "currency": "GHS",
      "placeholder": true
    },
    "HBsAg": {
      "price": 50,
      "code": "HBSAG",
      "category": "cat-4",
      "name": "HBsAg",
      "currency": "GHS",
      "placeholder": true
    },
    "HCV": {
      "price": 50,
      "code": "HCV",
      "category": "cat-4",
      "name": "HCV",
      "currency": "GHS",
      "placeholder": true
    },
    "Widal Test": {
      "price": 60,
      "code": "WIDAL",
      "category": "cat-4",
      "name": "Widal Test",
      "currency": "GHS",
      "placeholder": true
    },
    "Blood Group": {
      "price": 40,
      "code": "ABO",
      "category": "cat-9",
      "name": "Blood Group",
      "currency": "GHS",
      "placeholder": true
    },
    "CRP": {
      "price": 70,
      "code": "CRP",
      "category": "cat-4",
      "name": "CRP",
      "currency": "GHS",
      "placeholder": true
    },
    "ESR": {
      "price": 40,
      "code": "ESR",
      "category": "cat-1",
      "name": "ESR",
      "currency": "GHS",
      "placeholder": true
    },
    "Pregnancy Test (hCG)": {
      "price": 40,
      "code": "HCG",
      "category": "cat-5",
      "name": "Pregnancy Test (hCG)",
      "currency": "GHS",
      "placeholder": true
    },
    "Syphilis Screening": {
      "price": 50,
      "code": "SYPH",
      "category": "cat-4",
      "name": "Syphilis Screening",
      "currency": "GHS",
      "placeholder": true
    },
    "Stool R/E": {
      "price": 40,
      "code": "STOOLRE",
      "category": "cat-3",
      "name": "Stool R/E",
      "currency": "GHS",
      "placeholder": true
    },
    "H. pylori": {
      "price": 80,
      "code": "HPYL",
      "category": "cat-4",
      "name": "H. pylori",
      "currency": "GHS",
      "placeholder": true
    }
  },
  "imaging": {
    "X-Ray Chest PA": {
      "price": 100,
      "code": "XR-CHEST-PA",
      "category": "XR",
      "name": "X-Ray Chest PA",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Chest AP": {
      "price": 100,
      "code": "XR-CHEST-AP",
      "category": "XR",
      "name": "X-Ray Chest AP",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Chest Lateral": {
      "price": 100,
      "code": "XR-CHEST-LAT",
      "category": "XR",
      "name": "X-Ray Chest Lateral",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Skull AP/Lateral": {
      "price": 120,
      "code": "XR-SKULL",
      "category": "XR",
      "name": "X-Ray Skull AP/Lateral",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Spine Cervical": {
      "price": 120,
      "code": "XR-CSPINE",
      "category": "XR",
      "name": "X-Ray Spine Cervical",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Spine Lumbar": {
      "price": 120,
      "code": "XR-LSPINE",
      "category": "XR",
      "name": "X-Ray Spine Lumbar",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Abdomen Erect": {
      "price": 120,
      "code": "XR-ABD",
      "category": "XR",
      "name": "X-Ray Abdomen Erect",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Pelvis": {
      "price": 120,
      "code": "XR-PELVIS",
      "category": "XR",
      "name": "X-Ray Pelvis",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Upper Limb": {
      "price": 100,
      "code": "XR-ULIMB",
      "category": "XR",
      "name": "X-Ray Upper Limb",
      "currency": "GHS",
      "placeholder": true
    },
    "X-Ray Lower Limb": {
      "price": 100,
      "code": "XR-LLIMB",
      "category": "XR",
      "name": "X-Ray Lower Limb",
      "currency": "GHS",
      "placeholder": true
    },
    "CT Scan Head": {
      "price": 600,
      "code": "CT-HEAD",
      "category": "CT",
      "name": "CT Scan Head",
      "currency": "GHS",
      "placeholder": true
    },
    "CT Scan Chest": {
      "price": 700,
      "code": "CT-CHEST",
      "category": "CT",
      "name": "CT Scan Chest",
      "currency": "GHS",
      "placeholder": true
    },
    "CT Scan Abdomen": {
      "price": 700,
      "code": "CT-ABD",
      "category": "CT",
      "name": "CT Scan Abdomen",
      "currency": "GHS",
      "placeholder": true
    },
    "MRI Brain": {
      "price": 900,
      "code": "MRI-BRAIN",
      "category": "MRI",
      "name": "MRI Brain",
      "currency": "GHS",
      "placeholder": true
    },
    "MRI Spine": {
      "price": 900,
      "code": "MRI-SPINE",
      "category": "MRI",
      "name": "MRI Spine",
      "currency": "GHS",
      "placeholder": true
    },
    "Mammogram Bilateral": {
      "price": 250,
      "code": "MG-BILAT",
      "category": "MG",
      "name": "Mammogram Bilateral",
      "currency": "GHS",
      "placeholder": true
    },
    "Fluoroscopy Barium Swallow": {
      "price": 300,
      "code": "FL-BARIUM",
      "category": "FL",
      "name": "Fluoroscopy Barium Swallow",
      "currency": "GHS",
      "placeholder": true
    },
    "Obstetric Ultrasound": {
      "price": 150,
      "code": "US-OBS",
      "category": "US",
      "name": "Obstetric Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Abdominal Ultrasound": {
      "price": 150,
      "code": "US-ABD",
      "category": "US",
      "name": "Abdominal Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Pelvic Ultrasound": {
      "price": 150,
      "code": "US-PELVIS",
      "category": "US",
      "name": "Pelvic Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Transvaginal Ultrasound": {
      "price": 200,
      "code": "US-TV",
      "category": "US",
      "name": "Transvaginal Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Thyroid Ultrasound": {
      "price": 150,
      "code": "US-THYROID",
      "category": "US",
      "name": "Thyroid Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Breast Ultrasound": {
      "price": 150,
      "code": "US-BREAST",
      "category": "US",
      "name": "Breast Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Scrotal Ultrasound": {
      "price": 150,
      "code": "US-SCROTAL",
      "category": "US",
      "name": "Scrotal Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Doppler Ultrasound": {
      "price": 250,
      "code": "US-DOPPLER",
      "category": "US",
      "name": "Doppler Ultrasound",
      "currency": "GHS",
      "placeholder": true
    },
    "Echocardiogram": {
      "price": 300,
      "code": "US-ECHO",
      "category": "US",
      "name": "Echocardiogram",
      "currency": "GHS",
      "placeholder": true
    },
    "Abdominopelvic Ultrasound": {
      "price": 200,
      "code": "US-ABDPELV",
      "category": "US",
      "name": "Abdominopelvic Ultrasound",
      "currency": "GHS",
      "placeholder": true
    }
  }
};

module.exports = { PANELS, REFERENCE_RANGES, IMAGING_EXAMS, UNITS, PRICES };
