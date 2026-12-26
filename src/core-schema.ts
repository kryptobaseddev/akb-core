// Generated from schema/core.yaml by npm run generate. Do not edit.
import type { SchemaFile } from "./schema.ts";
export const CORE_SCHEMA: SchemaFile = {
  "akb": "1.0",
  "name": "akb-core",
  "version": "1.4.0",
  "audiences": {
    "public": {},
    "internal": {
      "includes": [
        "public"
      ]
    },
    "restricted": {
      "includes": [
        "internal"
      ]
    }
  },
  "spaces": {
    "main": {},
    "market": {
      "description": "Overrides main for one market, store or brand"
    },
    "project": {
      "description": "Knowledge that belongs to one project"
    },
    "agent": {
      "description": "What one agent has learned about its own work"
    },
    "user": {
      "description": "Memory about one person",
      "erasable": true
    },
    "session": {
      "description": "Working notes for one conversation",
      "erasable": true
    }
  },
  "kinds": {
    "fact": {
      "description": "One value, stored once. Other entries embed it as {{key}}.",
      "identity": [
        "subject",
        "attribute"
      ],
      "inline": true,
      "review_days": 180,
      "required": [
        "value"
      ],
      "fields": {
        "value": {
          "type": [
            "string",
            "number",
            "boolean"
          ]
        },
        "unit": {
          "type": "string"
        },
        "display": {
          "type": "string",
          "description": "How to write it in a sentence"
        },
        "subject": {
          "type": "string",
          "x-akb-name": true
        },
        "attribute": {
          "type": "string",
          "x-akb-name": true
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "qa": {
      "description": "A question with one approved answer.",
      "identity": [
        "question"
      ],
      "review_days": 180,
      "required": [
        "question",
        "answer"
      ],
      "fields": {
        "question": {
          "type": "string",
          "minLength": 3
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "answer": {
          "type": "string",
          "minLength": 1
        },
        "short_answer": {
          "type": "string",
          "maxLength": 480,
          "description": "For SMS or voice"
        },
        "use": {
          "enum": [
            "verbatim",
            "guidance"
          ],
          "default": "verbatim"
        },
        "notes": {
          "type": "string",
          "x-akb-audience": "internal",
          "description": "For agents only"
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "policy": {
      "description": "A rule the business commits to.",
      "governed": true,
      "review_days": 365,
      "required": [
        "statement"
      ],
      "fields": {
        "statement": {
          "type": "string",
          "minLength": 1
        },
        "applies_by": {
          "enum": [
            "now",
            "order_date",
            "request_date",
            "event_date"
          ],
          "default": "now"
        },
        "exceptions": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "notes": {
          "type": "string",
          "x-akb-audience": "internal"
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "triggers": {
          "x-akb-trigger": true
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "procedure": {
      "description": "Steps to follow, in order.",
      "review_days": 180,
      "required": [
        "steps"
      ],
      "fields": {
        "goal": {
          "type": "string"
        },
        "steps": {
          "type": "array",
          "minItems": 1,
          "items": {
            "type": "string"
          }
        },
        "escalate_when": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "triggers": {
          "x-akb-trigger": true
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "decision": {
      "description": "What was decided and why.",
      "governed": true,
      "required": [
        "decision",
        "rationale"
      ],
      "fields": {
        "decision": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "alternatives": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "decided_by": {
          "type": "string"
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "triggers": {
          "x-akb-trigger": true
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "term": {
      "description": "What a word means here.",
      "identity": [
        "term"
      ],
      "required": [
        "term",
        "definition"
      ],
      "fields": {
        "term": {
          "type": "string",
          "x-akb-name": true
        },
        "definition": {
          "type": "string"
        },
        "aliases": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "article": {
      "description": "Longer reference text in Markdown.",
      "review_days": 365,
      "required": [
        "body"
      ],
      "fields": {
        "summary": {
          "type": "string"
        },
        "body": {
          "type": "string"
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        },
        "part_of": {
          "x-akb-relation": "link",
          "x-akb-audience": "internal",
          "description": "Keys of the larger things this belongs to"
        }
      }
    },
    "preference": {
      "description": "How a person or agent wants things done.",
      "spaces": [
        "user",
        "agent"
      ],
      "identity": [
        "topic"
      ],
      "required": [
        "topic",
        "value"
      ],
      "fields": {
        "topic": {
          "type": "string",
          "x-akb-name": true
        },
        "value": {
          "type": "string"
        }
      }
    },
    "observation": {
      "description": "Something noticed that may matter later. Expires unless promoted.",
      "spaces": [
        "user",
        "agent",
        "session"
      ],
      "expires_days": 180,
      "required": [
        "text"
      ],
      "fields": {
        "text": {
          "type": "string"
        }
      }
    },
    "episode": {
      "description": "What happened in one interaction.",
      "spaces": [
        "user",
        "agent",
        "session"
      ],
      "expires_days": 365,
      "required": [
        "summary"
      ],
      "fields": {
        "summary": {
          "type": "string"
        },
        "outcome": {
          "type": "string"
        }
      }
    },
    "lesson": {
      "description": "Something an agent learned about doing its job.",
      "spaces": [
        "agent",
        "project"
      ],
      "review_days": 90,
      "required": [
        "when",
        "do"
      ],
      "fields": {
        "when": {
          "type": "string"
        },
        "do": {
          "type": "string"
        },
        "because": {
          "type": "string"
        },
        "phrasings": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Other ways people ask for this, in words the entry does not use. Helps search; left out of prompts"
        },
        "triggers": {
          "x-akb-trigger": true
        },
        "depends_on": {
          "x-akb-relation": "requires",
          "x-akb-audience": "internal",
          "description": "Keys of entries this rests on. When one changes, this is marked for another look"
        }
      }
    }
  },
  "approval": "solo",
  "competing": "declare",
  "names": {
    "dates": "refuse",
    "allow": []
  },
  "policy": [
    {
      "when": {
        "actor": [
          "human"
        ],
        "role": [
          "owner"
        ]
      },
      "then": {
        "auto": true
      }
    },
    {
      "when": {
        "actor": [
          "system"
        ]
      },
      "then": {
        "auto": true
      }
    },
    {
      "when": {
        "space": [
          "user",
          "agent",
          "session"
        ]
      },
      "then": {
        "auto": true
      }
    },
    {
      "when": {
        "kind": [
          "policy",
          "decision"
        ]
      },
      "then": {
        "review": 1,
        "by": [
          "owner"
        ],
        "evidence": [
          "document",
          "human",
          "system"
        ]
      }
    },
    {
      "when": {
        "actor": [
          "human"
        ],
        "role": [
          "editor"
        ]
      },
      "then": {
        "auto": true
      }
    },
    {
      "when": {
        "actor": [
          "agent"
        ],
        "op": [
          "verify"
        ]
      },
      "then": {
        "auto": true,
        "evidence": [
          "document",
          "human",
          "system"
        ]
      }
    },
    {
      "when": {
        "actor": [
          "agent"
        ],
        "audience": [
          "internal"
        ],
        "kind": [
          "fact",
          "qa",
          "term",
          "article",
          "procedure",
          "lesson"
        ]
      },
      "then": {
        "auto": true,
        "evidence": [
          "document",
          "human",
          "system"
        ]
      }
    },
    {
      "when": {},
      "then": {
        "review": 1,
        "by": [
          "owner",
          "editor"
        ]
      }
    }
  ]
};
