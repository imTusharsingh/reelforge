"use client";
import type { JSX } from "react";
import { StaticEntityRoute } from "../../../../components/static-entity-route";
import { PostDetail } from "../../../../features/publishing/post";

export default function Page(): JSX.Element {
  return (
    <StaticEntityRoute list="/publishing" param="postId">
      {(id) => <PostDetail key={id} postId={id} />}
    </StaticEntityRoute>
  );
}
