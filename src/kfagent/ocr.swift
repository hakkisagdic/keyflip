import Foundation
import Vision
import ImageIO

func run() -> Int32 {
  guard CommandLine.arguments.count >= 2 else {
    FileHandle.standardError.write(Data("usage: ocr <png-path>\n".utf8))
    return 1
  }
  let imagePath = CommandLine.arguments[1]
  let imageURL = URL(fileURLWithPath: imagePath)
  guard let src = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
        let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    FileHandle.standardError.write(Data("failed to load image\n".utf8))
    return 1
  }

  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true

  do {
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])
    let lines = (request.results ?? []).compactMap { obs in
      obs.topCandidates(1).first?.string
    }
    let payload: [String: Any] = ["lines": lines]
    let data = try JSONSerialization.data(withJSONObject: payload, options: [])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    return 0
  } catch {
    FileHandle.standardError.write(Data("ocr failed\n".utf8))
    return 1
  }
}

exit(run())
