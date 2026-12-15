// Serves a Core AI embedding bundle over the OpenAI-compatible /v1/embeddings API on loopback only.
import ArgumentParser
import CoreAIEmbeddings
import Foundation
import Hummingbird
import NIOCore
import NIOFoundationCompat

@main
struct CoreAIEmbed: AsyncParsableCommand {
    static let configuration = CommandConfiguration(
        commandName: "coreai-embed",
        abstract: "Serve a Core AI embedding bundle at http://127.0.0.1:<port>/v1/embeddings."
    )

    @Option(help: "Bundle directory exported by coreai-models (contains metadata.json).")
    var bundle: String

    @Option(help: "Model id reported by /v1/models and required in requests. Defaults to the bundle directory name.")
    var modelName: String?

    @Option(help: "Loopback port.")
    var port: Int = 11435

    @Option(help: "Matryoshka width to return; omit for the full dimension.")
    var dimensions: Int?

    @Flag(help: "Embed one text at startup so the first request does not pay for program loading.")
    var warm = false

    func run() async throws {
        setvbuf(stdout, nil, _IOLBF, 0)  // launchd writes stdout to a file; keep the log line-buffered
        let url = URL(filePath: (bundle as NSString).expandingTildeInPath)
        let name = modelName ?? url.lastPathComponent
        let model = QueuedEmbeddingModel(try await CoreAIEmbeddingModel(resourcesAt: url))
        if let dimensions, !model.matryoshkaDimensions.contains(dimensions), dimensions != model.dimension {
            throw ValidationError("--dimensions must be one of \(model.matryoshkaDimensions + [model.dimension]).")
        }
        if warm {
            let start = ContinuousClock.now
            _ = try await model.embed(texts: ["warm up"], dimensions: dimensions)
            print("warmed in \(ContinuousClock.now - start)")
        }
        let server = EmbeddingServer(model: model, name: name, dimensions: dimensions)
        print("coreai-embed serving \(name) (\(dimensions ?? model.dimension) dims) at http://127.0.0.1:\(port)")
        try await server.run(port: port)
    }
}

struct EmbeddingRequest: Decodable {
    let model: String?
    let input: [String]

    enum CodingKeys: String, CodingKey { case model, input }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        model = try container.decodeIfPresent(String.self, forKey: .model)
        if let single = try? container.decode(String.self, forKey: .input) {
            input = [single]
        } else {
            input = try container.decode([String].self, forKey: .input)
        }
    }
}

struct EmbeddingResponse: Encodable {
    struct Item: Encodable {
        let object = "embedding"
        let index: Int
        let embedding: [Float]
    }
    struct Usage: Encodable {
        let prompt_tokens = 0
        let total_tokens = 0
    }
    let object = "list"
    let data: [Item]
    let model: String
    let usage = Usage()
}

struct ModelList: Encodable {
    struct Model: Encodable {
        let id: String
        let object = "model"
        let owned_by = "coreai"
    }
    let object = "list"
    let data: [Model]
}

struct ErrorBody: Encodable {
    struct Detail: Encodable {
        let message: String
        let type: String
    }
    let error: Detail
}

struct EmbeddingServer: Sendable {
    static let maxInputs = 256
    static let maxBodyBytes = 16 * 1024 * 1024

    let model: QueuedEmbeddingModel
    let name: String
    let dimensions: Int?

    func run(port: Int) async throws {
        let router = Router()
        router.get("/health") { _, _ in json(.ok, ["status": "ok"]) }
        router.get("/v1/models") { _, _ in json(.ok, ModelList(data: [.init(id: name)])) }
        router.post("/v1/embeddings") { request, _ in try await embed(request) }
        let app = Application(router: router, configuration: .init(address: .hostname("127.0.0.1", port: port)))
        try await app.run()
    }

    private func embed(_ request: Request) async throws -> Response {
        let body: ByteBuffer
        do { body = try await request.body.collect(upTo: Self.maxBodyBytes) } catch {
            return failure(.contentTooLarge, "Request body exceeds \(Self.maxBodyBytes) bytes.", "invalid_request_error")
        }
        let parsed: EmbeddingRequest
        do { parsed = try JSONDecoder().decode(EmbeddingRequest.self, from: Data(buffer: body)) } catch {
            return failure(.badRequest, "Body must be JSON with input as a string or an array of strings.", "invalid_request_error")
        }
        if let requested = parsed.model, requested != name {
            return failure(.notFound, "Model \(requested) is not served here; this server serves \(name).", "model_not_found")
        }
        guard !parsed.input.isEmpty, parsed.input.count <= Self.maxInputs else {
            return failure(.badRequest, "input must hold 1 to \(Self.maxInputs) texts.", "invalid_request_error")
        }
        let vectors: [Embedding]
        do { vectors = try await model.embed(texts: parsed.input, dimensions: dimensions) } catch {
            return failure(.internalServerError, "Embedding failed: \(error)", "server_error")
        }
        let items = vectors.enumerated().map { EmbeddingResponse.Item(index: $0.offset, embedding: $0.element.vector) }
        return json(.ok, EmbeddingResponse(data: items, model: name))
    }

    private func failure(_ status: HTTPResponse.Status, _ message: String, _ type: String) -> Response {
        json(status, ErrorBody(error: .init(message: message, type: type)))
    }
}

func json(_ status: HTTPResponse.Status, _ value: some Encodable) -> Response {
    let data = (try? JSONEncoder().encode(value)) ?? Data("{}".utf8)
    return Response(status: status, headers: [.contentType: "application/json"], body: .init(byteBuffer: ByteBuffer(data: data)))
}
