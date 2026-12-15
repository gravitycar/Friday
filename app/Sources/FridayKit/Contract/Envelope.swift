import Foundation

struct RequestEnvelope<P: Encodable & Sendable>: Encodable, Sendable {
    let v: Int
    let rid: String
    let method: String
    let params: P
}

struct ResponseHead: Decodable {
    let v: Int
    let rid: String?
    let ok: Bool

    private enum CodingKeys: String, CodingKey {
        case v, rid, ok
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        v = try container.decode(Int.self, forKey: .v)
        rid = try container.decode(String?.self, forKey: .rid)
        ok = try container.decode(Bool.self, forKey: .ok)
    }
}

struct SuccessBody<R: Decodable>: Decodable {
    let result: R
}

struct FailureBody: Decodable {
    let error: ApiError
}

public struct ApiError: Codable, Sendable, Equatable, Error {
    public let code: ErrorCode
    public let message: String
    public let field: String?

    public init(code: ErrorCode, message: String, field: String? = nil) {
        self.code = code
        self.message = message
        self.field = field
    }
}
