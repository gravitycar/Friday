import Foundation

public enum JobFieldChange: Codable, Sendable, Equatable {
    case enabled(JobKey, Bool)
    case mode(JobKey, JobMode)
    case schedule(JobKey, String)
    case timezone(JobKey, String)
    case model(JobKey, String)
    case budgetUsd(JobKey, Double)

    private enum CodingKeys: String, CodingKey {
        case job, field, value
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let job = try container.decode(JobKey.self, forKey: .job)
        let field = try container.decode(String.self, forKey: .field)
        guard let known = JobField(rawValue: field) else {
            throw DecodingError.dataCorrupted(
                .init(
                    codingPath: container.codingPath + [CodingKeys.field],
                    debugDescription: "Unknown job field: \(field)"))
        }
        switch known {
        case .enabled: self = .enabled(job, try container.decode(Bool.self, forKey: .value))
        case .mode: self = .mode(job, try container.decode(JobMode.self, forKey: .value))
        case .schedule: self = .schedule(job, try container.decode(String.self, forKey: .value))
        case .timezone: self = .timezone(job, try container.decode(String.self, forKey: .value))
        case .model: self = .model(job, try container.decode(String.self, forKey: .value))
        case .budgetUsd: self = .budgetUsd(job, try container.decode(Double.self, forKey: .value))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .enabled(let job, let value):
            try container.encode(job, forKey: .job)
            try container.encode(JobField.enabled.rawValue, forKey: .field)
            try container.encode(value, forKey: .value)
        case .mode(let job, let value):
            try container.encode(job, forKey: .job)
            try container.encode(JobField.mode.rawValue, forKey: .field)
            try container.encode(value, forKey: .value)
        case .schedule(let job, let value):
            try container.encode(job, forKey: .job)
            try container.encode(JobField.schedule.rawValue, forKey: .field)
            try container.encode(value, forKey: .value)
        case .timezone(let job, let value):
            try container.encode(job, forKey: .job)
            try container.encode(JobField.timezone.rawValue, forKey: .field)
            try container.encode(value, forKey: .value)
        case .model(let job, let value):
            try container.encode(job, forKey: .job)
            try container.encode(JobField.model.rawValue, forKey: .field)
            try container.encode(value, forKey: .value)
        case .budgetUsd(let job, let value):
            try container.encode(job, forKey: .job)
            try container.encode(JobField.budgetUsd.rawValue, forKey: .field)
            try container.encode(value, forKey: .value)
        }
    }
}

public enum EngineSettingChange: Codable, Sendable, Equatable {
    case runLimitMac(Int)
    case checkoutPath(String)

    private enum CodingKeys: String, CodingKey {
        case field, value
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let field = try container.decode(String.self, forKey: .field)
        switch field {
        case "run_limit_mac": self = .runLimitMac(try container.decode(Int.self, forKey: .value))
        case "checkout_path": self = .checkoutPath(try container.decode(String.self, forKey: .value))
        default:
            throw DecodingError.dataCorrupted(
                .init(
                    codingPath: container.codingPath + [CodingKeys.field],
                    debugDescription: "Unknown engine setting: \(field)"))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .runLimitMac(let value):
            try container.encode("run_limit_mac", forKey: .field)
            try container.encode(value, forKey: .value)
        case .checkoutPath(let value):
            try container.encode("checkout_path", forKey: .field)
            try container.encode(value, forKey: .value)
        }
    }
}
