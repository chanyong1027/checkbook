package com.checkbook.common.exception;

import lombok.Getter;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;

@Getter
@RequiredArgsConstructor
public enum ErrorCode {

    INVALID_SEARCH_KEYWORD(HttpStatus.BAD_REQUEST, "검색어를 입력해주세요."),
    KEYWORD_TOO_LONG(HttpStatus.BAD_REQUEST, "검색어는 200자 이내로 입력해주세요."),
    INVALID_PAGING_PARAMETER(HttpStatus.BAD_REQUEST, "요청한 페이지 범위가 올바르지 않아요."),
    INVALID_REGION_CODE(HttpStatus.BAD_REQUEST, "올바른 지역 코드를 입력해주세요."),
    INVALID_LOCATION(HttpStatus.BAD_REQUEST, "올바른 위치 정보를 입력해주세요."),
    ISBN_REQUIRED(HttpStatus.BAD_REQUEST, "ISBN 정보가 필요합니다."),
    KEYWORD_NOT_SUPPORTED(HttpStatus.BAD_REQUEST, "ISBN으로만 조회할 수 있습니다. 책 후보 검색(/api/books/search)을 이용해주세요."),
    NON_STANDARD_ISBN(HttpStatus.BAD_REQUEST, "표준 ISBN이 아니라 조회할 수 없습니다."),

    LIBRARY_IDS_REQUIRED(HttpStatus.BAD_REQUEST, "도서관을 선택해주세요."),
    LIBRARY_IDS_LIMIT_EXCEEDED(HttpStatus.BAD_REQUEST, "도서관은 최대 20개까지 선택할 수 있습니다."),
    INVALID_LIBRARY_ID(HttpStatus.BAD_REQUEST, "올바른 도서관 ID를 입력해주세요."),

    INVALID_PUBLIC_LIBRARY_QUERY(HttpStatus.BAD_REQUEST, "도서관 조회 조건이 올바르지 않습니다."),
    PUBLIC_LIBRARY_CODES_LIMIT_EXCEEDED(HttpStatus.BAD_REQUEST, "내 도서관은 최대 5곳까지 조회할 수 있습니다."),
    UNKNOWN_PUBLIC_LIBRARY(HttpStatus.BAD_REQUEST, "찾을 수 없는 도서관이 있습니다. 도서관을 다시 선택해주세요."),

    INVALID_VENDOR_TYPE(HttpStatus.BAD_REQUEST, "올바른 벤더 타입을 입력해주세요. (KYOBO, BOOKCUBE)"),

    LIBRARY_NOT_FOUND(HttpStatus.NOT_FOUND, "존재하지 않는 도서관입니다."),
    NOT_FOUND(HttpStatus.NOT_FOUND, "요청한 주소를 찾을 수 없습니다."),
    METHOD_NOT_ALLOWED(HttpStatus.METHOD_NOT_ALLOWED, "지원하지 않는 요청 방식입니다."),

    RATE_LIMIT_EXCEEDED(HttpStatus.TOO_MANY_REQUESTS, "요청이 너무 많습니다. 잠시 후 다시 시도해주세요."),
    DAILY_REQUEST_LIMIT_EXCEEDED(HttpStatus.TOO_MANY_REQUESTS, "오늘 조회 한도를 모두 사용했어요. 자정 이후 다시 시도해 주세요."),
    PROVIDER_DAILY_LIMIT(HttpStatus.SERVICE_UNAVAILABLE, "오늘은 이용량이 많아 이 정보를 더 불러올 수 없어요. 내일 다시 시도해 주세요."),
    BOOK_SEARCH_UNAVAILABLE(HttpStatus.SERVICE_UNAVAILABLE, "지금은 책을 찾을 수 없어요. 잠시 후 다시 시도해 주세요."),

    // 의견 보내기(결정 2026-12-02). 빈 글·길이 초과·형식 오류는 원인을 가르지 않는 같은 400이다.
    // 화면은 이 code로 문구를 고르고, 메시지는 화면 문구와 같게 둔다
    FEEDBACK_REJECTED(HttpStatus.BAD_REQUEST, "보내지 못했어요. 다시 시도해 주세요."),
    FEEDBACK_DAILY_LIMIT_EXCEEDED(HttpStatus.TOO_MANY_REQUESTS, "오늘은 더 보낼 수 없어요. 내일 다시 보내 주세요."),
    FEEDBACK_CLOSED_TODAY(HttpStatus.SERVICE_UNAVAILABLE, "지금은 의견을 받을 수 없어요. 내일 다시 보내 주세요."),

    INTERNAL_SERVER_ERROR(HttpStatus.INTERNAL_SERVER_ERROR, "일시적인 오류가 발생했습니다.");

    private final HttpStatus httpStatus;
    private final String message;
}
